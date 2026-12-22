  // 兼容仅提供最小 style mock 的测试沙箱；真实浏览器均自带 getPropertyValue。
  if (typeof document !== 'undefined' && document?.documentElement?.style
    && typeof document.documentElement.style.getPropertyValue !== 'function') {
    document.documentElement.style.getPropertyValue = () => '';
  }
  // 单分片沙箱未加载共享层时保留原判断，避免能力函数缺席导致 ReferenceError。
  const uiWorkbuddyFamily = eid => typeof isWorkbuddyFamily === 'function'
    ? isWorkbuddyFamily(eid) : eid === 'workbuddy' || eid === 'workbuddy_intl';
  const uiWorkbuddyIntl = eid => typeof isWorkbuddyIntl === 'function'
    ? isWorkbuddyIntl(eid) : eid === 'workbuddy_intl';
  const uiCheckinSupported = eid => typeof isEngineCheckinSupported === 'function'
    ? isEngineCheckinSupported(eid) : eid === 'workbuddy' || eid === 'workbuddy_intl';
  const uiQuotaFamilyMode = eid => typeof engineQuotaFamilyMode === 'function'
    ? engineQuotaFamilyMode(eid) : (eid === 'agy' ? 'agy_split' : eid === 'claude' ? 'claude_opus' : '');

  // 用量趋势、限额容量预测、账户用量与上下文明细。
  const USAGE_CACHE_SCHEMA_VERSION = 2;
  function isFailedUsageStatus(status) {
    return ['error', 'failed'].includes(String(status ?? '').trim().toLowerCase());
  }
  function hasEffectiveUsage(item) {
    const num = value => Number(value) || 0;
    return num(item?.input_tokens) > 0 || num(item?.cached_tokens) > 0
      || num(item?.output_tokens) > 0 || num(item?.reasoning_tokens) > 0
      || num(item?.cost_usd) > 0;
  }
  // 失败记录仅在有效消耗 > 0 时照实计入，0 Token 且 0 费用的纯启动失败排除。
  function isExcludedFailedUsage(item) {
    return isFailedUsageStatus(item?.status) && !hasEffectiveUsage(item);
  }
  function isCurrentUsageCacheSnapshot(cache) {
    return cache?.cache_schema_version === USAGE_CACHE_SCHEMA_VERSION;
  }
  // 唯一统计读取源：先选与当前按钮窗口一致的快照，杜绝 usage/analytics 优先级分叉。
  function currentUsageAnalytics(cache = state.usageCache) {
    const direct = cache?.analytics || cache?.usage;
    const candidates = [direct, cache?.usage, cache?.analytics_by_days?.[String(state.usageDays)]];
    return candidates.find(item => item && typeof item === 'object' && Number(item.days) === Number(state.usageDays))
      || direct || {};
  }
  // 统计视图窗口天数真源：与当前展示统计快照一致，无有效统计时才回退按钮所选天数。
  function usageAnalyticsWindowDays(an, fallback = state.usageDays) {
    const actual = Number(an?.days);
    if ([7, 30].includes(actual)) return actual;
    const selected = Number(fallback);
    return [7, 30].includes(selected) ? selected : 7;
  }
  // 天数切换在途或按钮所选窗口与当前渲染快照尚未对齐时，重绘仍须保持切换忙态。
  function usageDaysSwitchBusy(an = currentUsageAnalytics()) {
    const selected = Number(state.usageDays);
    if (![7, 30].includes(selected)) return false;
    if (usageDaysSwitch && usageDaysSwitch.days === selected && !usageDaysSwitch.settled) return true;
    return [7, 30].includes(Number(an?.days)) && Number(an?.days) !== selected;
  }
  // 所有统计写回统一归一化两个别名字段，并把该窗口归档供下一次 0ms 切换。
  function withUsageAnalytics(cache, analytics, days = state.usageDays) {
    if (!cache || !analytics || typeof analytics !== 'object' || Number(analytics.days) !== Number(days)) return null;
    const payload = {analytics, usage: analytics};
    mergeUsageAnalyticsByDays(cache, payload);
    return {...cache, ...payload};
  }
  // 静默预取只补内存归档，不改变当前正在展示的窗口。
  function archiveUsageAnalytics(cache, analytics) {
    if (!cache || !analytics || typeof analytics !== 'object') return cache;
    const payload = {analytics, usage: analytics};
    mergeUsageAnalyticsByDays(cache, payload);
    return {...cache, analytics_by_days: payload.analytics_by_days};
  }
  // 00 _state_markdown 会先恢复快照；旧口径可能包含失败记录，在任何渲染前立即丢弃。
  if (state.usageCache && !isCurrentUsageCacheSnapshot(state.usageCache)) {
    state.usageCache = null;
    try { localStorage.removeItem(usageStorageKey); } catch (_) {}
  }
  const usageMetrics = {tokens:'Tokens', cost:'费用', turns:'对话轮次'};
  const usageNumberSelector = '.kpi-val, .trend-stat > strong, .wb-credits-num, .remote-quota-remaining, .remote-quota-grid > div > strong, .channel-card-quota strong, .multi-acct-credit-pill strong';
  function captureUsageNumbers(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    return [...root.querySelectorAll(usageNumberSelector)].map(el => el.textContent);
  }
  const usageNumberTargets = new Map();
  function syncUsageMotionNumbers(root, previous = null) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const hidden = typeof document !== 'undefined' && Boolean(document.hidden);
    const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    // 局部刷新趋势指标时保留仍挂载的 KPI 终值，便于切回前台统一收尾。
    for (const el of usageNumberTargets.keys()) if (typeof root.contains !== 'function' || !root.contains(el)) usageNumberTargets.delete(el);
    [...root.querySelectorAll(usageNumberSelector)].forEach((el, index) => {
      // 始终以格式化终值作为基线，接口缺失、后台挂起或减少动效时都不会留空。
      const targetText = el.textContent;
      usageNumberTargets.set(el, targetText);
      if (previous && previous[index] !== undefined && previous[index] !== targetText && !hidden && !reduced && typeof window.TailMotion?.animateNumber === 'function') {
        // 先恢复上一次有效显示值，数字滚动才有明确起点；接口缺失时不触碰终值。
        el.textContent = previous[index];
        window.TailMotion?.animateNumber?.(el, targetText);
      }
    });
  }
  // 从后台切回时立即落格式化终值，避免暂停中的数字滚动留下空白或中间值。
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    for (const [el, targetText] of usageNumberTargets) if (el.isConnected) el.textContent = targetText;
  });
  function syncMotionSliders() {
    window.TailMotion?.syncSliders?.(true);
  }
  // 与 88_motion_craft 滑块宿主选择器保持一致，用于判断局部更新是否新增或销毁了宿主。
  const usageSliderHostSelector = '.side-scope-tabs,.sheet-tabs,.seg-group,.seg-tabs,.setting-seg,.pc-eng-chips,.ext-hub-tabs,.mcp-subtabs,.mode-scope-bar,.mode-segments,.model-tabs,.model-depth-pills,.mode-efforts,.mode-timeout-group,.effort-pills,.budget-presets,.budget-since-modes,.ctx-preset-seg,.mcb-cols,.mcb-tabs,.ptabs,.client-artifact-pills,.cli-diag-filters,.inbox-filters,.cli-account-choices,[role="tablist"],.settings-nav-list';
  function captureUsageSliderHosts(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    try { return [...root.querySelectorAll(usageSliderHostSelector)]; } catch (_) { return []; }
  }
  function usageSliderHostsChanged(before, root) {
    const after = captureUsageSliderHosts(root);
    if (!Array.isArray(before) || after.length !== before.length) return true;
    return before.some((host, index) => after[index] !== host);
  }
  function dayParts(day) {
    const input=positive(day.input_tokens), hits=positive(day.cached_tokens), output=positive(day.output_tokens);
    const cached=input ? Math.min(input,hits) : hits;
    const fresh=input||hits||output ? Math.max(0,input-cached) : positive(day.tokens);
    return [fresh,cached,output];
  }
  function dayValue(day,metric) {
    return metric==='tokens' ? positive(day.tokens ?? dayParts(day).reduce((sum,num)=>sum+num,0)) : positive(day[metric==='cost'?'cost_usd':'turns']);
  }
  function usageDelta(daily,metric) {
    if(daily.length<2)return '暂无对比数据';
    const before=dayValue(daily.at(-2),metric), now=dayValue(daily.at(-1),metric);
    if(now===before)return '较昨日持平';
    if(!before)return '昨日 0';
    return `较昨日 ${now>before?'+':''}${((now-before)/before*100).toFixed(1)}%`;
  }
  function usageDeltaPillHtml(text) {
    const cls = text.includes('+') ? 'usage-delta-pill is-up' : text.includes('-') ? 'usage-delta-pill is-down' : 'usage-delta-pill';
    return `<span class="${cls}">${escapeHtml(text)}</span>`;
  }
  function renderUsageDeltaPill(daily, metric) {
    return usageDeltaPillHtml(usageDelta(daily, metric));
  }
  function renderTrendDayDeltaPill(daily, activeIndex, metric) {
    if (activeIndex === 0) return usageDeltaPillHtml('周期首日');
    if (activeIndex < 0 || activeIndex >= daily.length) return usageDeltaPillHtml('暂无对比数据');
    const before = dayValue(daily[activeIndex - 1], metric);
    const now = dayValue(daily[activeIndex], metric);
    if (now === before) return usageDeltaPillHtml('较前日持平');
    if (!before) return usageDeltaPillHtml('前日 0');
    const pct = ((now - before) / before * 100).toFixed(1);
    if (pct === '0.0' || pct === '-0.0') return usageDeltaPillHtml('较前日持平');
    return usageDeltaPillHtml(`较前日 ${now > before ? '+' : ''}${pct}%`);
  }
  function dayCaption(day) {
    const [fresh,cached,output]=dayParts(day);
    return `${day.date ?? ''}：${fmtTokens(dayValue(day,'tokens'))} Tokens · 新增输入 ${fmtTokens(fresh)} · 缓存命中 ${fmtTokens(cached)} · 输出 ${fmtTokens(output)} · ${fmtUsd(positive(day.cost_usd))} · ${positive(day.turns)} 轮`;
  }
  const shortUsageDate = day => String(day.date ?? '').slice(-5);
  function selectedUsageIndex(daily, selectedKey = undefined) {
    // 未选择任何一天时返回 -1，表示当前展示周期汇总。
    if (!Array.isArray(daily) || !daily.length) return -1;
    const useGlobal = selectedKey === undefined;
    const rawKey = useGlobal ? state.usageSelectedDate : selectedKey;
    if (!rawKey) return -1;
    const index = daily.findIndex(day => day && (day.date === rawKey || (day.dateKey && day.dateKey === rawKey)));
    if (index !== -1) return index;
    // 选中日期已不在当前时间窗口内：全局模式清空选择并回到汇总；显式传参不污染全局状态。
    if (useGlobal) state.usageSelectedDate = '';
    return -1;
  }
  function buildAccountTrendContext(data, engine, accountId, days = state.usageDays, series = null, rangeUsage = null) {
    const targetDays = usageAnalyticsWindowDays(currentUsageAnalytics(data), days);
    const rawSeries = Array.isArray(series) ? series : getAccountDailySeries(data, engine, accountId, targetDays);
    const rawRange = rangeUsage && typeof rangeUsage === 'object' ? rangeUsage : getAccountRangeUsage(data, engine, accountId, targetDays);
    const todayKey = getTodayDateKeyCn();
    const daily = rawSeries.map(day => {
      const dateKey = String(day?.dateKey || '').trim() || normalizeUsageDayKey(day?.date, todayKey) || String(day?.date || '');
      const shortDate = dateKey.length >= 10 ? dateKey.slice(5) : String(day?.date || dateKey);
      const inputTokens = positive(day?.input_tokens);
      const cachedTokens = positive(day?.cached_tokens);
      const outputTokens = positive(day?.output_tokens);
      const totalTokens = positive(day?.total_tokens ?? day?.tokens);
      const costUsd = positive(day?.cost_usd);
      const calls = positive(day?.calls ?? day?.turns);
      return {
        dateKey,
        date: shortDate,
        tokens: totalTokens,
        total_tokens: totalTokens,
        input_tokens: inputTokens,
        cached_tokens: cachedTokens,
        output_tokens: outputTokens,
        cost_usd: costUsd,
        turns: calls,
        calls,
      };
    });
    const totalTokens = positive(rawRange?.total_tokens ?? rawRange?.tokens);
    const inputTokens = positive(rawRange?.input_tokens);
    const cachedTokens = positive(rawRange?.cached_tokens);
    const outputTokens = positive(rawRange?.output_tokens);
    const costUsd = positive(rawRange?.cost_usd);
    const calls = positive(rawRange?.calls ?? rawRange?.turns);
    const todayEntry = daily.find(item => item.dateKey === todayKey) || null;
    const cacheDenom = Math.max(inputTokens, cachedTokens);
    const cacheHitPct = cacheDenom > 0 ? Math.max(0, Math.min(100, cachedTokens / cacheDenom * 100)) : 0;
    const totals = {
      total_tokens: totalTokens,
      tokens: totalTokens,
      input_tokens: inputTokens,
      cached_tokens: cachedTokens,
      output_tokens: outputTokens,
      cost_usd: costUsd,
      turns: calls,
      calls,
      today_tokens: todayEntry ? positive(todayEntry.total_tokens) : 0,
      cache_hit_pct: Number(cacheHitPct.toFixed(1)),
    };
    return {daily, totals, days: targetDays, series: rawSeries, rangeUsage: rawRange};
  }
  // 把周期总计转换成与单日一致的结构，供趋势面板与底部明细复用。
  function usageTotalsAsDay(tot) {
    return {
      tokens: positive(tot?.total_tokens),
      input_tokens: positive(tot?.input_tokens),
      cached_tokens: positive(tot?.cached_tokens),
      output_tokens: positive(tot?.output_tokens),
      cost_usd: positive(tot?.cost_usd),
      turns: positive(tot?.turns),
    };
  }
  // 统一解析当前用量范围：选中某天则按当天，否则按周期汇总。
  function resolveUsageScope(an, fallbackModels = []) {
    const daily = an?.daily || [], tot = an?.totals || {}, days = usageAnalyticsWindowDays(an);
    const index = selectedUsageIndex(daily);
    if (index >= 0) {
      const day = daily[index];
      return {
        isDay: true, index, date: day.date, label: shortUsageDate(day), badgeText: `已选 ${shortUsageDate(day)}`, summary: day,
        byEngine: Array.isArray(day.by_engine) ? day.by_engine : [],
        byModel: Array.isArray(day.by_model) ? day.by_model : [],
        byAccount: Array.isArray(day.by_account) ? day.by_account : [],
      };
    }
    return {
      isDay: false, index: -1, date: '', label: `${days}天汇总`, badgeText: `${days}天汇总`, summary: usageTotalsAsDay(tot),
      byEngine: an?.by_engine || [], byModel: an?.by_model || fallbackModels || [],
      byAccount: Array.isArray(an?.by_account) ? an.by_account : [],
    };
  }
  function trendMetrics(day, {isSummary = false, daily = [], totals = {}, activeIndex = -1, days = 0, turnsLabel = '对话轮次'} = {}) {
    const current = day || usageTotalsAsDay(totals);
    const [fresh,cached,output] = dayParts(current);
    // 汇总态优先采用服务端缓存率，单日与悬停态统一按输入构成计算。
    const serverCachePct = Number(totals?.cache_hit_pct);
    const cachePct = isSummary && totals?.cache_hit_pct !== null && totals?.cache_hit_pct !== undefined && Number.isFinite(serverCachePct)
      ? Math.max(0, Math.min(100, serverCachePct))
      : (fresh + cached > 0 ? cached / (fresh + cached) * 100 : 0);
    const dayTokens = dayValue(current, 'tokens');
    const periodDays = Number(days) > 0 ? Number(days) : (Number(state?.usageDays) > 0 ? Number(state.usageDays) : (daily.length || 7));
    const resolvedIndex = Number.isInteger(activeIndex) && activeIndex >= 0 && activeIndex < daily.length
      ? activeIndex
      : (!isSummary && day?.date && daily.length ? daily.findIndex(item => item && item.date === day.date) : -1);
    let tokensSubHtml;
    if (isSummary) {
      const hasToday = totals?.today_tokens !== null && totals?.today_tokens !== undefined;
      const todayTokens = hasToday ? (totals.today_tokens || 0) : (daily.length ? dayValue(daily.at(-1), 'tokens') : 0);
      tokensSubHtml = `<div class="trend-stat-sub trend-stat-tokens-sub"><span class="trend-sub-label">今日 ${fmtTokens(todayTokens)}</span> ${renderUsageDeltaPill(daily, 'tokens')}</div>`;
    } else {
      const periodTotal = positive(totals?.total_tokens ?? totals?.tokens) || daily.reduce((sum, item) => sum + dayValue(item, 'tokens'), 0);
      const sharePct = periodTotal > 0 ? Math.max(0, Math.min(100, dayTokens / periodTotal * 100)) : 0;
      tokensSubHtml = `<div class="trend-stat-sub trend-stat-tokens-sub"><span class="trend-sub-label">占${periodDays}天 ${sharePct.toFixed(1)}%</span> ${renderTrendDayDeltaPill(daily, resolvedIndex, 'tokens')}</div>`;
    }
    return `<div class="trend-stat trend-stat-tokens"><div class="trend-stat-top"><span>Tokens</span><strong>${fmtTokens(dayTokens)}</strong></div>${tokensSubHtml}<div class="trend-split">${[[cached,'命中',1],[fresh,'新增',0],[output,'输出',2]].map(([count,label,layer])=>`<span class="layer-${layer}">${label} ${fmtTokens(count)}</span>`).join('')}</div></div>
      <div class="trend-stat trend-stat-cache"><div class="trend-stat-top"><span>缓存命中率</span><strong>${cachePct.toFixed(1)}%</strong></div><div class="trend-stat-sub">命中 ${fmtTokens(cached)}</div></div>
      <div class="trend-stat trend-stat-cost"><div class="trend-stat-top"><span>等效费用</span><strong>${fmtUsd(dayValue(current,'cost'))}</strong></div><div class="trend-stat-sub">${escapeHtml(turnsLabel)} ${dayValue(current,'turns')}</div></div>`;
  }
  function renderTrendPanel(daily, totals, days = state.usageDays, opts = {}) {
    const hasCustomSelected = Boolean(opts && Object.hasOwn(opts, 'selectedDate'));
    const selected = selectedUsageIndex(daily, hasCustomSelected ? opts.selectedDate : undefined);
    const isDay = selected >= 0;
    const panelId = opts && Object.hasOwn(opts, 'panelId') ? String(opts.panelId || '') : 'chartHoverLabel';
    const clearAttr = String(opts?.clearAttr || 'data-usage-clear-day');
    const turnsLabel = opts?.turnsLabel ? String(opts.turnsLabel) : '对话轮次';
    const badgeText = isDay ? `已选 ${shortUsageDate(daily[selected])}` : `${days}天汇总`;
    // 无趋势数据时仍用周期总计渲染统一概览，避免整组指标消失。
    const bodyHtml = `<div class="trend-metrics">${trendMetrics(isDay ? daily[selected] : usageTotalsAsDay(totals), {isSummary: !isDay, daily, totals, activeIndex: isDay ? selected : -1, days, turnsLabel})}</div>`;
    const idAttr = panelId ? `id="${escapeHtml(panelId)}" ` : '';
    return `<div ${idAttr}class="usage-unified-overview" data-trend-panel>
      <p class="usage-cost-disclaimer" role="note">等效费用按官方单价折算，非实际支出</p>
      <div class="trend-panel-head"><div class="trend-panel-selection"><span class="trend-selected${isDay ? '' : ' is-summary'}" aria-live="polite">${escapeHtml(badgeText)}</span><span class="trend-preview" hidden></span><button type="button" class="trend-today" ${clearAttr} ${isDay ? '' : 'hidden'}>返回汇总</button></div>
      <span class="trend-totals">${isDay ? '' : '点击日期柱查看单日'}</span></div>
      ${bodyHtml}</div>`;
  }
  const trendPlot = {width:720, left:50, right:672, top:18, bottom:154, labelY:174, pillWidth:48};

  function niceScale(peak, steps = 3) {
    if (!Number.isFinite(peak) || peak <= 0) return {max:0, ticks:[0]};
    const count = Number.isInteger(steps) && steps > 0 ? steps : 3;
    const exponent = Math.floor(Math.log10(Math.max(Number.MIN_VALUE, peak / count)));
    const factors = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    for (const factor of factors) {
      // 先按十进制系数生成各刻度，避免 0.3 × 3 的浮点误差误选下一档。
      const units = Math.round(factor * 10);
      const tickAt = i => Number(`${units * i}e${exponent - 1}`);
      const max = tickAt(count);
      if (!Number.isFinite(max)) break;
      if (tickAt(1) > 0 && max >= peak) {
        return {max, ticks:Array.from({length:count + 1}, (_, i) => tickAt(i))};
      }
    }
    // 浮点上限附近已无可表示的更大规整刻度。
    return {max:peak, ticks:Array.from({length:count + 1}, (_, i) => peak * (i / count))};
  }
  function fmtTrendAxisTokens(n) {
    const unit = [[1e12,'T'], [1e9,'B'], [1e6,'M'], [1e3,'K']].find(([size]) => n >= size);
    return unit ? Number((n / unit[0]).toPrecision(6)) + unit[1] : String(Number(n.toPrecision(6)));
  }
  function fmtTrendAxisUsd(n) {
    const label = fmtTrendAxisTokens(n);
    return '$' + (label.length > 6 && n < 1 ? Number(n.toPrecision(3)).toExponential().replace('e+', 'e') : label);
  }

  function trendMonotoneCurve(points) {
    if (!points.length) return '';
    const {top, bottom} = trendPlot;
    const bounded = points.map(([x,y]) => [x, Math.max(top, Math.min(bottom, y))]);
    const slopes = bounded.slice(1).map(([x,y], i) => (y - bounded[i][1]) / (x - bounded[i][0]));
    const tangents = bounded.map((_, i) => {
      if (!i) return slopes[0];
      if (i === slopes.length) return slopes[i-1];
      return slopes[i-1] * slopes[i] <= 0 ? 0 : (slopes[i-1] + slopes[i]) / 2;
    });
    // Fritsch–Carlson 限制相邻切线；平台及正负斜率交界处保持水平。
    slopes.forEach((slope, i) => {
      if (!slope) { tangents[i] = tangents[i+1] = 0; return; }
      const norm = Math.hypot(tangents[i] / slope, tangents[i+1] / slope);
      if (norm > 3) {
        tangents[i] *= 3 / norm;
        tangents[i+1] *= 3 / norm;
      }
    });
    return bounded.map(([x,y], i) => {
      if (!i) return `M${x},${y}`;
      const [previousX, previousY] = bounded[i-1], dx = (x - previousX) / 3;
      const clamp = value => Math.max(Math.min(previousY,y), Math.min(Math.max(previousY,y), value));
      return `C${previousX+dx},${clamp(previousY+dx*tangents[i-1])} ${x-dx},${clamp(y-dx*tangents[i])} ${x},${y}`;
    }).join(' ');
  }
  const trendStep = length => (trendPlot.right-trendPlot.left)/length;
  const trendX = (i,length) => trendPlot.left+trendStep(length)*(i+.5);
  const trendSamples = length => length<=7 ? Array.from({length},(_,i)=>i) :
    Array.from({length:6},(_,i)=>Math.round(i*(length-1)/5));
  function trendDates(length,selected,samples=trendSamples(length)) {
    const dates = new Map(samples.map(i=>[i,trendX(i,length)]));
    // 未选中具体日期时无需为 -1 预留胶囊位置。
    if (selected < 0 || dates.has(selected)) return dates;
    // 未抽中的锁定日也保留在日期轴，先给胶囊留位置，再推开附近刻度。
    const order=[...samples,selected].sort((a,b)=>a-b), at=order.indexOf(selected);
    const gap=54, inset=trendPlot.pillWidth/2+3;
    const center=Math.max(inset+at*gap,Math.min(trendPlot.width-inset-(order.length-1-at)*gap,trendX(selected,length)));
    dates.set(selected,center);
    for (let i=at-1;i>=0;i--) dates.set(order[i],Math.min(dates.get(order[i]),dates.get(order[i+1])-gap));
    for (let i=at+1;i<order.length;i++) dates.set(order[i],Math.max(dates.get(order[i]),dates.get(order[i-1])+gap));
    return dates;
  }
  const trendDateLeader = (column,mark) => column===mark ? '' : `M${column},${trendPlot.bottom+5} L${mark},${trendPlot.labelY-12}`;
  function renderTrendBar(parts, total, tokenMax, i, x, width, radius, current, clipPrefix = 'usage-bar-clip-') {
    const {top, bottom} = trendPlot;
    const className = `trend-bar${current ? ' is-current' : ''}`;
    const group = `<g class="${className}" data-trend-index="${i}">`;
    if (!total || !tokenMax) return group + '</g>';
    const sum = parts.reduce((a,b) => a+b, 0);
    if (!sum) return group + '</g>';
    const height = Math.max(2.5, (total / tokenMax) * (bottom - top));
    const heights = parts.map(part => part / sum * height);
    if (height >= 7) {
      const largest = heights.indexOf(Math.max(...heights));
      heights.forEach((h, layer) => {
        if (h > 0 && h < 1.5) {
          const transfer = Math.min(1.5 - h, Math.max(0, heights[largest] - 1.5));
          heights[largest] -= transfer;
          heights[layer] += transfer;
        }
      });
    }
    const left = x - width/2, right = x + width/2, y = bottom - height;
    const r = Math.min(radius, height, width/2);
    const outline = `M${left},${bottom}V${y+r}Q${left},${y} ${left+r},${y}H${right-r}Q${right},${y} ${right},${y+r}V${bottom}Z`;
    let edge = bottom;
    const segments = [1,0,2].filter(layer => heights[layer] > 0).map(layer => {
      edge -= heights[layer];
      return `<rect class="layer-${layer}" x="${left}" y="${edge}" width="${width}" height="${heights[layer]}"/>`;
    }).join('');
    const clipId = `${escapeHtml(clipPrefix || 'usage-bar-clip-')}${i}`;
    return `${group}<defs><clipPath id="${clipId}"><path d="${outline}"/></clipPath></defs>
      <g clip-path="url(#${clipId})">${segments}</g></g>`;
  }

  function renderTrendSvg(daily, opts = {}) {
    const n = daily.length;
    const hasCustomSelected = Boolean(opts && Object.hasOwn(opts, 'selectedDate'));
    const selected = selectedUsageIndex(daily, hasCustomSelected ? opts.selectedDate : undefined);
    const clipPrefix = opts && opts.clipPrefix !== undefined ? String(opts.clipPrefix || 'usage-bar-clip-') : 'usage-bar-clip-';
    const dayAttr = opts?.dayAttr ? String(opts.dayAttr).replace(/[^a-zA-Z0-9_-]/g, '') : '';
    const parts = daily.map(dayParts), totals = daily.map(day => dayValue(day,'tokens'));
    const fees = daily.map(day => dayValue(day,'cost'));
    const peak = Math.max(0,...totals), feePeak = Math.max(0,...fees);
    const tokens = niceScale(peak), cost = niceScale(feePeak);
    const {width,left,right,top,bottom,labelY,pillWidth} = trendPlot;
    const span = bottom-top, step = n ? trendStep(n) : 0;
    const barWidth = n === 1 ? 28 : n <= 7 ? Math.min(28, step * 0.34) : Math.max(6, Math.min(12, step * 0.56));
    const spotWidth = Math.min(Math.max(barWidth+14,24),step*.88);
    const spot = x => `x="${x-spotWidth/2}" y="${top}" width="${spotWidth}" height="${span}" rx="6"`;
    const samples = trendSamples(n), dates = n ? trendDates(n,selected,samples) : new Map();
    const coords = fees.map((fee,i) => [trendX(i,n), bottom - (cost.max ? fee/cost.max : 0)*span]);
    const levels = [0,1,2,3].map(i => bottom - span*i/3);
    const grid = levels.map((y,i) => `<line class="trend-grid${i ? '' : ' trend-baseline'}" x1="${left}" x2="${right}" y1="${y}" y2="${y}"/>`).join('');
    const ticks = (scale,x,anchor,format) => scale.ticks.map((value,i) =>
      `<text x="${x}" y="${levels[i]}" text-anchor="${anchor}">${format(value)}</text>`).join('');
    const selectedSpotWidth = Math.min(width - 4, Math.max(spotWidth, pillWidth));
    const columns = coords.map(([x],i) => {
      const isCurrent = i === selected;
      let spotRect = spot(x);
      if (isCurrent) {
        // 选中高亮与底部日期胶囊同宽同中心，并夹紧在 viewBox 内避免首末列裁切。
        const markX = dates.get(i) ?? x;
        const center = Math.max(selectedSpotWidth / 2 + 2, Math.min(width - selectedSpotWidth / 2 - 2, markX));
        spotRect = `x="${center - selectedSpotWidth / 2}" y="${top - 2}" width="${selectedSpotWidth}" height="${span + 4}" rx="8"`;
      }
      return `<g class="trend-column${isCurrent?' is-current':''}" data-trend-index="${i}">
      <rect class="trend-spot" ${spotRect}/><line class="trend-crosshair" x1="${x}" x2="${x}" y1="${top}" y2="${bottom}"/></g>`;
    }).join('');
    const bars = parts.map((values,i) => renderTrendBar(values,totals[i],tokens.max,i,coords[i][0],barWidth,n<=7?5:2.5,i===selected,clipPrefix)).join('');
    const curveD = n>1 ? trendMonotoneCurve(coords) : '';
    const curve = n>1 ? `${feePeak ? `<path class="trend-line-halo" d="${curveD}"/>` : ''}<path class="trend-line${feePeak ? '' : ' is-zero'}" d="${curveD}"/>` : '';
    const points = daily.map((day,i) => {
      const [x,y] = coords[i], locked = i===selected, markX = dates.get(i)??x;
      const date = escapeHtml(shortUsageDate(day));
      const dayKey = escapeHtml(String(day.dateKey || day.date || ''));
      const extraDayAttr = dayAttr && dayKey ? ` ${dayAttr}="${dayKey}"` : '';
      return `<g class="chart-pt${locked?' is-current is-locked':''}" data-trend-index="${i}" data-day-idx="${i}"${extraDayAttr} tabindex="0" role="button" aria-pressed="${locked}" aria-label="${escapeHtml(dayCaption(day))}">
        <rect class="trend-key-focus" ${spot(x)}/>
        <circle class="trend-halo" cx="${x}" cy="${y}" r="8"/>
        <circle class="trend-node" cx="${x}" cy="${y}" r="2.6"/><circle class="trend-node-active" cx="${x}" cy="${y}" r="4"/>
        <rect class="trend-hit" x="${x-step/2}" y="${top-6}" width="${step}" height="${span+14}"/>
        <path class="trend-date-leader" d="${trendDateLeader(x,markX)}"/>
        <g class="trend-date-anchor" transform="translate(${markX} ${labelY})">
          ${samples.includes(i)?`<text class="trend-x-label">${date}</text>`:''}
          <g class="trend-date-mark"><rect x="${-pillWidth/2}" y="-9" width="${pillWidth}" height="18" rx="9"/><text>${date}</text></g>
        </g></g>`;
    }).join('');
    return `<div class="trend-subbar">
        <div class="usage-legend"><span class="layer-1">缓存命中</span><span class="layer-0">新增输入</span><span class="layer-2">输出</span><span class="layer-3">等效费用</span></div>
        <span class="trend-peak-meta">${peak || feePeak ? `峰值 ${fmtTokens(peak)} Tokens · ${fmtUsd(feePeak)}` : n ? '暂无消耗' : '暂无趋势数据'}</span>
      </div><svg class="chart-svg usage-chart${n>10?' is-dense':''}${n===1?' is-single':''}" viewBox="0 0 ${width} 188" role="group" aria-label="Tokens、费用与对话轮次趋势">
      ${grid}<g class="trend-axis-ticks">${ticks(tokens,left-6,'end',fmtTrendAxisTokens)}${ticks(cost,right+6,'start',fmtTrendAxisUsd)}</g>
      ${columns}${bars}${curve}${points}</svg>`;
  }
  function updateTrendSelection(card, {index,lock=false,clear=false,toggle=false}={}) {
    const isAccount = card?.dataset?.usageTrendScope === 'account';
    const panel = isAccount
      ? (card.querySelector('[data-trend-panel]') || card.querySelector('.usage-unified-overview'))
      : card.querySelector('#chartHoverLabel');
    let daily = [], totals = {}, days = Number(state.usageDays || 7);
    let an = null, acctCtx = null, engine = '', accountId = '', todayKey = '';
    if (isAccount) {
      engine = String(card.dataset?.usageAcctEngine || '').trim();
      accountId = String(card.dataset?.usageAcctId || '').trim();
      days = usageAnalyticsWindowDays(currentUsageAnalytics(), state.usageDays);
      todayKey = getTodayDateKeyCn();
      acctCtx = buildAccountTrendContext(state.usageCache, engine, accountId, days);
      daily = acctCtx.daily;
      totals = acctCtx.totals;
    } else {
      an = currentUsageAnalytics();
      daily = an.daily || [];
      totals = an.totals || {};
      days = usageAnalyticsWindowDays(an, state.usageDays);
    }
    if (!panel || (!clear && index !== undefined && !daily[index])) return;
    let changed = false;
    if (isAccount) {
      if (clear) {
        state.usageAcctDay = '';
        state.usageAcctScope = 'range';
        changed = true;
      } else if (lock && index !== undefined) {
        const targetKey = daily[index].dateKey || normalizeUsageDayKey(daily[index].date, todayKey) || daily[index].date;
        const currentKey = normalizeUsageDayKey(state.usageAcctDay, todayKey) || String(state.usageAcctDay || '').trim();
        if (toggle && state.usageAcctScope === 'day' && currentKey === targetKey) {
          state.usageAcctDay = '';
          state.usageAcctScope = 'range';
        } else {
          state.usageAcctDay = targetKey;
          state.usageAcctScope = 'day';
        }
        changed = true;
      }
    } else if (clear) {
      // 主动清空选择，回到周期汇总。
      state.usageSelectedDate = '';
      changed = true;
    } else if (lock && index !== undefined) {
      // 再次点击同一天则取消选择；否则锁定为新的一天。
      state.usageSelectedDate = (toggle && state.usageSelectedDate === daily[index].date) ? '' : daily[index].date;
      changed = true;
    }
    const acctSelectedKey = isAccount && state.usageAcctScope === 'day'
      ? (normalizeUsageDayKey(state.usageAcctDay, todayKey) || String(state.usageAcctDay || '').trim())
      : '';
    const selected = isAccount ? selectedUsageIndex(daily, acctSelectedKey) : selectedUsageIndex(daily);
    const active = changed ? selected : (index !== undefined ? index : selected);
    const isHovering = active >= 0 && active !== selected;
    card.querySelector('.usage-chart')?.classList.toggle('is-hovering', isHovering);
    const dates = changed && daily.length > 7 ? trendDates(daily.length, selected) : null;
    const {width, top, bottom, pillWidth} = trendPlot;
    const span = bottom - top, step = daily.length ? trendStep(daily.length) : 0;
    const barWidth = daily.length === 1 ? 28 : daily.length <= 7 ? Math.min(28, step * 0.34) : Math.max(6, Math.min(12, step * 0.56));
    const spotWidth = Math.min(Math.max(barWidth + 14, 24), step * 0.88);
    const selectedSpotWidth = Math.min(width - 4, Math.max(spotWidth, pillWidth));
    for (const mark of card.querySelectorAll('[data-trend-index]')) {
      const i = Number(mark.dataset.trendIndex);
      mark.classList.toggle('is-current', active >= 0 && i === active);
      mark.classList.toggle('is-preview', isHovering && i === active);
      mark.classList.toggle('is-locked', selected >= 0 && i === selected);
      if (changed && mark.classList.contains('chart-pt')) {
        mark.setAttribute('aria-pressed', String(selected >= 0 && i === selected));
        if (dates) {
          const column = trendX(i, daily.length), dateX = dates.get(i) ?? column;
          mark.querySelector('.trend-date-anchor')?.setAttribute('transform', `translate(${dateX} ${trendPlot.labelY})`);
          mark.querySelector('.trend-date-leader')?.setAttribute('d', trendDateLeader(column, dateX));
        }
      } else if (changed && isAccount && dates && mark.classList.contains('trend-column')) {
        const spotEl = mark.querySelector('.trend-spot');
        if (spotEl) {
          const column = trendX(i, daily.length);
          if (i === selected) {
            const markX = dates.get(i) ?? column;
            const center = Math.max(selectedSpotWidth / 2 + 2, Math.min(width - selectedSpotWidth / 2 - 2, markX));
            spotEl.setAttribute('x', String(center - selectedSpotWidth / 2));
            spotEl.setAttribute('y', String(top - 2));
            spotEl.setAttribute('width', String(selectedSpotWidth));
            spotEl.setAttribute('height', String(span + 4));
            spotEl.setAttribute('rx', '8');
          } else {
            spotEl.setAttribute('x', String(column - spotWidth / 2));
            spotEl.setAttribute('y', String(top));
            spotEl.setAttribute('width', String(spotWidth));
            spotEl.setAttribute('height', String(span));
            spotEl.setAttribute('rx', '6');
          }
        }
      }
    }
    const badge = panel.querySelector('.trend-selected'), preview = panel.querySelector('.trend-preview');
    const selectedLabel = selected >= 0 ? `已选 ${shortUsageDate(daily[selected])}` : `${days}天汇总`;
    if (badge) {
      if (badge.textContent !== selectedLabel) badge.textContent = selectedLabel;
      badge.classList?.toggle?.('is-summary', selected < 0);
    }
    if (preview) {
      preview.hidden = !isHovering;
      if (!preview.hidden) preview.textContent = `预览 ${shortUsageDate(daily[active])}`;
    }
    const clearBtn = panel.querySelector('[data-usage-clear-day]');
    if (clearBtn) clearBtn.hidden = selected < 0;
    const totalsHint = panel.querySelector('.trend-totals');
    if (totalsHint) totalsHint.textContent = selected >= 0 ? '' : '点击日期柱查看单日';
    const metrics = panel.querySelector('.trend-metrics');
    if (metrics) {
      const previousMetrics = captureUsageNumbers(metrics);
      metrics.innerHTML = trendMetrics(active >= 0 ? daily[active] : usageTotalsAsDay(totals), {isSummary: active < 0, daily, totals, activeIndex: active, days});
      metrics.hidden = false;
      syncUsageMotionNumbers(metrics, previousMetrics);
    }
    if (changed) {
      if (isAccount) {
        // 原地替换下方「模型消耗明细」，保持图表高亮与滚动位置稳定。
        const detailRoot = card.closest?.('.usage-acct-detail') || null;
        const modelSec = detailRoot?.querySelector?.('.usage-model-sec') || null;
        if (modelSec && acctCtx) {
          const scroller = card.closest?.('.usage-mobile-sheet-body, .usage-detail-pane, #sheetBody') || null;
          const prevScroll = scroller && typeof scroller.scrollTop === 'number' ? scroller.scrollTop : null;
          const nextScope = selected >= 0 ? 'day' : 'range';
          const nextDayKey = selected >= 0 ? daily[selected].dateKey : '';
          const nextActiveUsage = nextScope === 'day'
            ? (acctCtx.series.find(day => day.dateKey === nextDayKey) || getAccountDayUsage(state.usageCache, engine, accountId, nextDayKey))
            : acctCtx.rangeUsage;
          const colorMap = buildModelColorMap(acctCtx.rangeUsage.models);
          const nextModelHtml = renderAccountModelSectionHtml({
            days, scope: nextScope, selectedDayKey: nextDayKey, todayKey, activeUsage: nextActiveUsage, colorMap,
            engine, accountId,
          });
          if ('outerHTML' in modelSec) modelSec.outerHTML = nextModelHtml;
          if (prevScroll !== null) scroller.scrollTop = prevScroll;
        }
      } else {
        // 真正切换范围时原地刷新下方明细，避免整页重绘导致滚动跳动。
        const detailsEl = card.closest?.('#sheetBody')?.querySelector?.('#usageScopeDetails') || (typeof document !== 'undefined' ? document.getElementById?.('usageScopeDetails') : null);
        if (detailsEl) {
          const detailsState = captureUsageDetailsState(detailsEl);
          const updated = updateUsageRankingDom(detailsEl, an, state.usageCache?.by_model, an);
          if (!updated) detailsEl.innerHTML = renderUsageRankingCard(an, state.usageCache?.by_model, an);
          restoreUsageDetailsState(detailsEl, detailsState);
        }
      }
      syncMotionSliders();
    }
  }
  function handleTrendEvent(event) {
    const card=event.target.closest('.usage-trend-card');
    if (!card) return;
    const isAccount = card.dataset?.usageTrendScope === 'account';
    const point=event.target.closest('.chart-pt'), svg=event.target.closest('.usage-chart');
    const type=event.type;
    if (type==='pointerdown' && point && event.button===0) {
      // 点按不触发 SVG 键盘焦点，按 Tab 进入时仍保留焦点提示。
      event.preventDefault();
      const focused=document.activeElement;
      if (svg?.contains(focused)) focused.blur();
    } else if (type==='click' && event.target.closest('[data-usage-clear-day]')) {
      if (isAccount) event.stopPropagation?.();
      updateTrendSelection(card,{clear:true});
    } else if (type==='keydown' && event.key==='Escape') {
      const hasLocked = isAccount
        ? (state.usageAcctScope === 'day' && Boolean(state.usageAcctDay))
        : Boolean(state.usageSelectedDate);
      if (hasLocked && !(isAccount && state.usageMobileDetailOpen)) {
        event.preventDefault();
        if (isAccount) event.stopPropagation?.();
        updateTrendSelection(card,{clear:true});
      }
    } else if (type==='mouseout') {
      if (svg && !event.relatedTarget?.closest?.('.chart-pt')) updateTrendSelection(card);
    } else if (point) {
      const index=Number(point.dataset.trendIndex);
      if (type==='mouseover' && !point.contains(event.relatedTarget)) updateTrendSelection(card,{index});
      if (type==='click' || (type==='keydown' && ['Enter',' '].includes(event.key))) {
        event.preventDefault();
        if (isAccount && type==='click') event.stopPropagation?.();
        updateTrendSelection(card,{index,lock:true,toggle:true});
      }
    }
  }
  // 优先采用服务端缓存率，缺失时按缓存 Token 占输入 Token 的比例计算。
  function modelCacheHitPct(row) {
    if (typeof row?.cache_hit_pct === 'number' && Number.isFinite(row.cache_hit_pct))
      return Math.max(0, Math.min(100, Number(row.cache_hit_pct.toFixed(1))));
    const input = positive(row?.input_tokens);
    if (!(input > 0)) return null;
    const cached = Math.min(input, positive(row?.cached_tokens));
    return Number((cached * 100 / input).toFixed(1));
  }
  // 缓存率保留一位小数，无有效输入记录时显示占位符。
  function fmtCacheHitPct(pct) {
    return pct == null ? '—' : `${pct.toFixed(1)}%`;
  }
  // 按缓存率分档展示标签，并提供缓存 Token 与输入 Token 的悬浮提示。
  function cacheHitTone(pct) {
    return pct == null ? 'is-na' : pct >= 85 ? 'is-high' : pct >= 60 ? 'is-mid' : 'is-low';
  }
  function renderModelCachePill(row) {
    const pct = modelCacheHitPct(row), input = positive(row?.input_tokens), cached = Math.min(input, positive(row?.cached_tokens));
    const tone = cacheHitTone(pct);
    const title = pct == null ? '暂无输入 Token 记录' : `缓存命中 ${fmtTokens(cached)} / 输入 ${fmtTokens(input)}`;
    return `<span class="model-cache-pill ${tone}" title="${escapeHtml(title)}">缓存 ${fmtCacheHitPct(pct)}</span>`;
  }
  // ===== W8 统计页：友好模型名、积分制引擎展示与按引擎维度辅助 =====
  const MODEL_BRAND_NAMES = {
    claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', deepseek: 'DeepSeek',
    qwen: 'Qwen', kimi: 'Kimi', glm: 'GLM', grok: 'Grok', mistral: 'Mistral',
    llama: 'Llama', minimax: 'MiniMax', nemotron: 'Nemotron', muse: 'Muse',
    step: 'Step', hy: 'HY', o1: 'O1', o3: 'O3', o4: 'O4',
  };
  function appModelState() {
    return typeof state !== 'undefined' && state ? state : null;
  }
  function metadataDisplayName(meta, rawId) {
    const raw = String(rawId || '').trim();
    const last = raw.slice(raw.lastIndexOf('/') + 1);
    const rawKeys = new Set([raw.toLowerCase(), last.toLowerCase()].filter(Boolean));
    const accept = value => {
      const text = typeof value === 'string' ? value.trim() : '';
      return text && !rawKeys.has(text.toLowerCase()) ? text : '';
    };
    if (typeof meta === 'string') return accept(meta);
    if (!meta || typeof meta !== 'object') return '';
    for (const field of ['display_name', 'displayName', 'display_label', 'friendly_name', 'friendlyName', 'model_label', 'label', 'name']) {
      const hit = accept(meta[field]);
      if (hit) return hit;
    }
    return '';
  }
  function modelMetadataDisplayName(rawModelId) {
    const raw = String(rawModelId || '').trim();
    if (!raw) return '';
    const appState = appModelState();
    if (!appState) return '';
    const last = raw.slice(raw.lastIndexOf('/') + 1);
    const keys = [...new Set([raw, raw.replace(/^\/+/, ''), last].filter(Boolean))];
    const lowered = new Set(keys.map(key => key.toLowerCase()));
    const findInTable = table => {
      if (!table || typeof table !== 'object' || Array.isArray(table)) return '';
      for (const key of keys) {
        if (Object.hasOwn(table, key)) {
          const hit = metadataDisplayName(table[key], raw);
          if (hit) return hit;
        }
      }
      for (const [key, meta] of Object.entries(table)) {
        if (lowered.has(String(key).toLowerCase())) {
          const hit = metadataDisplayName(meta, raw);
          if (hit) return hit;
        }
      }
      return '';
    };
    const overrideHit = findInTable(appState.modelMetadataOverrides);
    if (overrideHit) return overrideHit;
    const normalizeSuffixKey = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    // 目录 label 若只是剥掉原始 ID 尾部变体后缀（如 -sg / -x）的基础名，不得覆盖带后缀的原始模型 ID。
    const hitDropsVariantSuffix = (rawId, hit) => {
      const rawNorm = normalizeSuffixKey(rawId);
      const hitNorm = normalizeSuffixKey(hit);
      return Boolean(hitNorm && rawNorm && hitNorm.length < rawNorm.length && rawNorm.startsWith(hitNorm));
    };
    for (const engine of Array.isArray(appState.engines) ? appState.engines : []) {
      const rows = Array.isArray(engine?.preset_models) ? engine.preset_models
        : (Array.isArray(engine?.models) ? engine.models : []);
      const wbEngine = uiWorkbuddyFamily(String(engine?.id ?? engine?.engine ?? '').trim());
      for (const row of rows) {
        const id = typeof row === 'string' ? row : String(row?.id ?? row?.model ?? row?.name ?? '').trim();
        if (!id || !lowered.has(id.toLowerCase())) continue;
        if (row && typeof row === 'object') {
          const hit = metadataDisplayName(row, id);
          if (hit && hit.toLowerCase() !== id.toLowerCase()) {
            if (hitDropsVariantSuffix(raw, hit) || (wbEngine && hitDropsVariantSuffix(id, hit))) continue;
            return hit;
          }
        }
      }
    }
    for (const provider of Array.isArray(appState.customProviders) ? appState.customProviders : []) {
      const hit = findInTable(provider?.model_metadata);
      if (hit) return hit;
    }
    return '';
  }
  function formatFriendlyModelName(rawModelId, explicitDisplayName = '') {
    const raw = String(rawModelId ?? '').trim();
    if (!raw) return '默认';
    const explicit = typeof explicitDisplayName === 'string' ? explicitDisplayName.trim() : '';
    if (explicit && explicit.toLowerCase() !== raw.toLowerCase()) return explicit;
    const fromMeta = modelMetadataDisplayName(raw);
    if (fromMeta) return fromMeta;
    let base = raw.slice(raw.lastIndexOf('/') + 1);
    base = base.replace(/^models\//i, '').replace(/-(?:20\d{2}-?\d{2}-?\d{2}|\d{8})$/i, '');
    if (!base) return raw;
    // 中文或已含空格的展示名保持原样，避免误改。
    if (/[^\x00-\x7f]/.test(base)) return base;
    const rawTokens = base.split(/[-_\s]+/).filter(Boolean);
    const tokens = [];
    for (const token of rawTokens) {
      const lower = token.toLowerCase();
      if (!tokens.length) {
        const glued = lower.match(/^([a-z]+)(\d.*)$/);
        if (MODEL_BRAND_NAMES[lower]) {
          tokens.push(MODEL_BRAND_NAMES[lower]);
        } else if (glued && MODEL_BRAND_NAMES[glued[1]]) {
          const brand = MODEL_BRAND_NAMES[glued[1]];
          if (brand === 'HY') tokens.push(brand + glued[2]);
          else { tokens.push(brand); tokens.push(glued[2]); }
        } else {
          tokens.push(lower.charAt(0).toUpperCase() + lower.slice(1));
        }
        continue;
      }
      if (/^v\d/.test(lower)) { tokens.push('V' + lower.slice(1)); continue; }
      if (/^[a-z]\d/.test(lower)) { tokens.push(lower.charAt(0).toUpperCase() + lower.slice(1)); continue; }
      if (/^\d/.test(lower)) {
        const prev = tokens[tokens.length - 1] || '';
        if (/^(?:\d+(?:\.\d+)?|V\d+(?:\.\d+)?)$/.test(prev) && /^\d{1,2}$/.test(lower)) {
          tokens[tokens.length - 1] = `${prev}.${lower}`;
        } else {
          tokens.push(lower);
        }
        continue;
      }
      tokens.push(lower.charAt(0).toUpperCase() + lower.slice(1));
    }
    let out = '';
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!i) { out = token; continue; }
      const first = tokens[0];
      const versionLike = /^(?:\d|V\d)/.test(token);
      if (i === 1 && (first === 'GPT' || first === 'GLM') && versionLike) out += '-' + token;
      else out += ' ' + token;
    }
    return out || raw;
  }
  function finiteCreditNumber(...values) {
    for (const value of values) {
      const num = parseQuotaNum(value);
      if (num !== null) return num;
    }
    return null;
  }
  function creditsFields(source) {
    if (!source || typeof source !== 'object') return {used: null, remaining: null, capacity: null};
    const nested = source.credits && typeof source.credits === 'object' ? source.credits : null;
    let used = finiteCreditNumber(
      source.credits_used, source.credits_consumed, source.credits_spent, source.used_credits,
      source.credit_used, source.credits_used_total,
      nested?.used, nested?.credits_used, nested?.consumed, nested?.spent
    );
    const capacity = finiteCreditNumber(
      source.credits_capacity, source.credits_limit, source.credits_total_capacity,
      source.credit_capacity, nested?.capacity, nested?.limit, nested?.total_capacity
    );
    let remaining = finiteCreditNumber(
      source.credits_remaining, source.credits_left, source.remaining_credits,
      source.credit_remaining, source.credits_total, source.credits,
      nested?.remaining, nested?.left, nested?.total
    );
    const usedPct = finiteCreditNumber(source.credits_used_pct, nested?.used_pct);
    if (remaining === null && capacity !== null && used !== null) remaining = Math.max(0, capacity - used);
    if (used === null && capacity !== null && remaining !== null) used = Math.max(0, capacity - remaining);
    if (used === null && capacity !== null && usedPct !== null) {
      used = capacity * Math.min(100, Math.max(0, usedPct)) / 100;
      if (remaining === null) remaining = Math.max(0, capacity - used);
    }
    return {used, remaining, capacity};
  }
  function quotaCreditsInfo(engine, data = appModelState()?.usageCache) {
    const id = String(engine || '').trim();
    const empty = {used: null, remaining: null, capacity: null, has: false};
    const cache = data && Array.isArray(data.quotas) ? data : appModelState()?.usageCache;
    if (!id || !cache || !Array.isArray(cache.quotas)) return empty;
    const card = cache.quotas.find(q => q && String(q.engine || '').trim() === id);
    if (!card) return empty;
    let fields = creditsFields(card);
    if (fields.used === null && fields.remaining === null && fields.capacity === null
      && Array.isArray(card.accounts_quotas) && card.accounts_quotas.length) {
      let used = 0, remaining = 0, capacity = 0;
      let anyUsed = false, anyRemaining = false, anyCapacity = false;
      for (const acct of card.accounts_quotas) {
        if (!acct || typeof acct !== 'object' || acct.logged_in === false) continue;
        const part = creditsFields(acct);
        if (part.used === null && part.remaining === null && part.capacity === null) continue;
        if (part.used !== null) { used += part.used; anyUsed = true; }
        if (part.remaining !== null) { remaining += part.remaining; anyRemaining = true; }
        if (part.capacity !== null) { capacity += part.capacity; anyCapacity = true; }
      }
      fields = {
        used: anyUsed ? used : null,
        remaining: anyRemaining ? remaining : null,
        capacity: anyCapacity ? capacity : null,
      };
    }
    const has = fields.used !== null || fields.remaining !== null || fields.capacity !== null;
    return {...fields, has};
  }
  function rowCreditsConsumption(row) {
    if (!row || typeof row !== 'object') return null;
    const nested = row.credits && typeof row.credits === 'object' ? row.credits : null;
    return finiteCreditNumber(
      row.workbuddy_credits, row.credits_consumed, row.credits_spent, row.credit_consumed,
      row.credits_used_total, nested?.consumed, nested?.spent
    );
  }
  function engineCreditsInfo(engine, row = null, data = appModelState()?.usageCache, opts = {}) {
    const cache = data && Array.isArray(data.quotas) ? data : appModelState()?.usageCache;
    const cardInfo = opts.cardFallback === false
      ? {used: null, remaining: null, capacity: null, has: false}
      : quotaCreditsInfo(engine, cache);
    const rowInfo = creditsFields(row);
    const consumed = rowCreditsConsumption(row);
    const base = cardInfo.has ? cardInfo : rowInfo;
    const used = base.used ?? rowInfo.used;
    const remaining = base.remaining ?? rowInfo.remaining;
    const capacity = base.capacity ?? rowInfo.capacity;
    if (used === null && remaining === null && capacity === null && consumed === null) return null;
    return {used, remaining, capacity, consumed};
  }
  function renderCreditsBadge(engine, row = null, data = appModelState()?.usageCache, opts = {}) {
    const info = engineCreditsInfo(engine, row, data, opts);
    if (!info) return '';
    const parts = [];
    if (info.consumed !== null) parts.push(`消耗 ${fmtCompactCredit(info.consumed)} 积分`);
    if (info.remaining !== null && info.used !== null && info.consumed === null) {
      parts.push(`已用 ${fmtCompactCredit(info.used)} / 剩余 ${fmtCompactCredit(info.remaining)} 积分`);
    } else if (info.remaining !== null) {
      parts.push(`剩余 ${fmtCompactCredit(info.remaining)} 积分`);
    } else if (info.used !== null) {
      parts.push(`已用 ${fmtCompactCredit(info.used)} 积分`);
    } else if (info.capacity !== null) {
      parts.push(`共 ${fmtCompactCredit(info.capacity)} 积分`);
    }
    if (!parts.length) return '';
    const label = String(typeof cleanEngineTitle === 'function' ? cleanEngineTitle(engine) : engine || '积分服务').trim();
    const titleParts = [`${label} 积分`];
    if (info.capacity !== null) titleParts.push(`总额 ${fmtCompactCredit(info.capacity)}`);
    if (info.used !== null) titleParts.push(`已用 ${fmtCompactCredit(info.used)}`);
    if (info.remaining !== null) titleParts.push(`剩余 ${fmtCompactCredit(info.remaining)}`);
    if (info.consumed !== null) titleParts.push(`统计周期消耗 ${fmtCompactCredit(info.consumed)}`);
    return `<span class="usage-credits-badge mono" title="${escapeHtml(titleParts.join(' · '))}">${escapeHtml(parts.join(' · '))}</span>`;
  }
  function renderUsageCreditsSummary(an, data = appModelState()?.usageCache) {
    const cache = data && Array.isArray(data.quotas) ? data : appModelState()?.usageCache;
    const engineIds = [];
    const seen = new Set();
    const add = engine => {
      const id = String(engine || '').trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      engineIds.push(id);
    };
    for (const row of Array.isArray(an?.by_engine) ? an.by_engine : []) add(row?.engine);
    for (const row of Array.isArray(an?.by_model) ? an.by_model : []) add(row?.engine);
    if (Array.isArray(cache?.quotas)) {
      for (const q of cache.quotas) {
        if (!q?.engine) continue;
        if (quotaCreditsInfo(q.engine, cache).has) add(q.engine);
      }
    }
    const items = [];
    for (const engine of engineIds) {
      const row = (Array.isArray(an?.by_engine) ? an.by_engine : []).find(r => String(r?.engine || '').trim() === engine) || null;
      const badge = renderCreditsBadge(engine, row, cache);
      if (!badge) continue;
      const label = String(typeof cleanEngineTitle === 'function' ? cleanEngineTitle(engine) : engine).trim();
      items.push(`<span class="usage-credits-item"><strong>${escapeHtml(label)}</strong>${badge}</span>`);
    }
    if (!items.length) return '';
    return `<div class="usage-credits-summary" role="group" aria-label="积分制服务积分"><span class="usage-credits-title">积分</span>${items.join('')}</div>`;
  }
  // 账号排行显示名：优先有效 account_name，其次实时账号目录/模型账号列表，再回落历史名与默认账号。
  function isValidUsageAccountName(value) {
    const text = String(value ?? '').trim();
    if (!text || text === 'default' || text === '__untracked__') return false;
    if (/^[a-f0-9]{32}$/i.test(text)) return false;
    return true;
  }
  function usageAccountDirectoryName(engine, accountId, usageData = null) {
    const targetEngine = String(engine || '').trim();
    const targetId = String(accountId || '').trim();
    if (!targetEngine || !targetId || targetId === 'default' || targetId === '__untracked__') return '';
    const family = uiWorkbuddyFamily(targetEngine);
    const directory = new Map();
    const add = (eng, id, name) => {
      const e = String(eng || '').trim();
      const i = String(id ?? '').trim();
      const n = String(name ?? '').trim();
      if (!e || !i || !isValidUsageAccountName(n) || n === i) return;
      const key = `${e}|${i}`;
      if (!directory.has(key)) directory.set(key, n);
    };
    const addList = (eng, list) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        add(item.engine || item.engine_id || item.engineId || eng,
          item.account_id ?? item.accountId ?? item.id ?? item.account ?? item.key,
          item.account_label || item.account_name || item.name || item.label || item.display_name || item.displayName);
      }
    };
    const scanEngines = (list) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const eng = item.engine || item.engine_id || item.engineId || item.id || item.key || '';
        const accounts = item.accounts || item.items || item.account_items || item.account_list;
        if (Array.isArray(accounts)) addList(eng, accounts);
        else if (accounts && typeof accounts === 'object') {
          for (const [id, value] of Object.entries(accounts)) {
            if (typeof value === 'string') add(eng, id, value);
            else if (value && typeof value === 'object') {
              add(eng, value.account_id ?? value.id ?? id,
                value.account_label || value.account_name || value.name || value.label);
            }
          }
        }
        add(eng, item.account_id ?? item.accountId, item.account_label || item.account_name || item.name);
      }
    };
    const st = appModelState();
    scanEngines(usageData?.engines);
    scanEngines(usageData?.summary?.engines);
    scanEngines(st?.summary?.engines);
    scanEngines(st?.usageCache?.engines);
    scanEngines(st?.engines);
    for (const source of [st?.engineAccounts, usageData?.engineAccounts, st?.usageCache?.engineAccounts]) {
      if (!source || typeof source !== 'object') continue;
      for (const [eng, group] of Object.entries(source)) {
        if (!group || typeof group !== 'object') continue;
        addList(eng, group.items || group.accounts);
      }
    }
    for (const source of [st?.accountQuotas, st?.usageCache?.accountQuotas]) {
      if (!source || typeof source !== 'object') continue;
      for (const [eng, bucket] of Object.entries(source)) {
        if (!bucket || typeof bucket !== 'object') continue;
        addList(eng, bucket.accounts);
      }
    }
    for (const source of [usageData?.quotas, st?.usageCache?.quotas, usageData?.accounts_quotas]) {
      if (!Array.isArray(source)) continue;
      for (const q of source) {
        if (!q || typeof q !== 'object') continue;
        const eng = q.engine || q.id || '';
        addList(eng, q.accounts_quotas);
        add(eng, q.account_id ?? q.active_account_id, q.account_label || q.active_account_label || q.account_name || q.account);
      }
    }
    const modelSources = [usageData?.loggedInAccounts, usageData?.model?.loggedInAccounts, st?.usageWorkbenchModel?.loggedInAccounts];
    for (const cache of [usageData, st?.usageCache]) {
      if (!cache || typeof cache !== 'object' || !Array.isArray(cache.quotas)) continue;
      try {
        const built = buildUsageWorkbenchModel(cache);
        if (built?.loggedInAccounts) modelSources.push(built.loggedInAccounts);
      } catch (_) {}
    }
    for (const list of modelSources) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const acct = item.acct || item.account || item;
        if (!acct || typeof acct !== 'object') continue;
        add(item.engine || acct.engine || '',
          acct.account_id ?? acct.id ?? item.account_id,
          acct.account_label || acct.account_name || acct.account || acct.name || acct.label || item.name);
      }
    }
    if (typeof accountName === 'function') {
      try {
        const live = accountName(targetEngine, targetId);
        if (isValidUsageAccountName(live) && String(live).trim() !== targetId) add(targetEngine, targetId, live);
      } catch (_) {}
    }
    const exact = directory.get(`${targetEngine}|${targetId}`);
    if (exact) return exact;
    if (family) {
      for (const [key, value] of directory) {
        const cut = key.indexOf('|');
        if (cut < 0) continue;
        const eng = key.slice(0, cut);
        const id = key.slice(cut + 1);
        if (id === targetId && uiWorkbuddyFamily(eng)) return value;
      }
    }
    return '';
  }
  function usageAccountDisplayLabel(row, usageData = null) {
    const rawName = String(row?.account_name || '').trim();
    if (isValidUsageAccountName(rawName)) return rawName;
    const live = usageAccountDirectoryName(row?.engine, row?.account_id, usageData);
    if (live) return live;
    const historical = String(row?.historical_account_name || '').trim();
    if (isValidUsageAccountName(historical)) {
      return historical.endsWith('（已删除）') ? historical : `${historical}（已删除）`;
    }
    if (String(row?.account_id ?? '').trim() === 'default' || rawName === 'default') return '默认账号';
    return '已删除账号';
  }
  function usageRankTab() {
    return ['model', 'account', 'engine'].includes(state.usageRankTab) ? state.usageRankTab : 'model';
  }
  function usageRankShowAll(tab) {
    return Boolean(state.usageRankShowAll?.[tab]);
  }
  function usageRankEmptyHint(scope) {
    return scope.isDay ? `${escapeHtml(scope.label)} 暂无已完成对话记录。` : '所选时间范围内暂无已完成对话记录。';
  }
  // 排行正文与卡片骨架分离，便于只替换列表主体并保留分段控件 DOM。
  function renderUsageRankingContent(an, fallbackModels = [], usageData = currentUsageAnalytics()) {
    const scope = resolveUsageScope(an, fallbackModels);
    const tab = usageRankTab();
    const models = scope.byModel;
    const engineSource = scope.isDay
      ? scope.byEngine
      : (scope.byEngine.length ? scope.byEngine : (Array.isArray(usageData?.by_engine) ? usageData.by_engine : []));
    const engines = engineSource.filter(Boolean).slice();
    const accountSource = scope.isDay
      ? scope.byAccount
      : (scope.byAccount.length ? scope.byAccount : (Array.isArray(usageData?.by_account) ? usageData.by_account : []));
    const accounts = accountSource
      .filter(Boolean)
      .slice()
      .sort((a, b) => {
        const untracked = row => String(row?.account_id || '') === '__untracked__' || String(row?.account_name || '') === '__untracked__';
        if (untracked(a) !== untracked(b)) return untracked(a) ? 1 : -1;
        return positive(b.total_tokens) - positive(a.total_tokens);
      });
    const totalByTab = { model: models.length, account: accounts.length, engine: engines.length };
    const total = totalByTab[tab] || 0;
    const showAll = usageRankShowAll(tab);
    const visibleCount = showAll ? total : Math.min(total, 8);
    const moreBtn = total > 8
      ? `<button type="button" class="soft-btn is-sm usage-rank-more" data-usage-rank-more="${tab}" data-show-next="${showAll ? '0' : '1'}">${showAll ? '收起 ▴' : `展开全部 ${total} 项 ▾`}</button>`
      : '';
    let bodyHtml = '';
    if (tab === 'model') {
      const field = models.some(row => positive(row.cost_usd)) ? 'cost_usd' : 'tokens';
      const sorted = models.slice().sort((first, second) => positive(second[field]) - positive(first[field]));
      const top = sorted.slice(0, visibleCount);
      const maxVal = positive(top[0]?.[field]) || 1;
      const rowsHtml = top.length
        ? `<div class="model-rank usage-rank-models">${top.map((row, index) => {
            const engine = String(cleanEngineTitle(row.engine) || '').trim();
            const rawModel = String(row.model || '默认');
            const friendlyModel = formatFriendlyModelName(rawModel, row.display_name || row.model_label);
            const creditsBadge = renderCreditsBadge(row.engine, row, usageData, {cardFallback: false});
            return `
            <div class="rank-row">
              <div class="rank-top">
                <span class="rank-name" title="${escapeHtml(rawModel)}"><strong>${index + 1}. ${escapeHtml(friendlyModel)}</strong>${engine ? ` <small>${escapeHtml(engine)}</small>` : ''}</span>
                <span class="rank-meta"><span class="rank-figures">${field === 'cost_usd'
                  ? `<b class="rank-lead">${fmtUsd(positive(row.cost_usd))}</b><span class="rank-sub">${fmtTokens(row.tokens)} Tokens · ${positive(row.turns ?? row.turn_count)} 轮</span>`
                  : `<b class="rank-lead">${fmtTokens(row.tokens)} Tokens</b><span class="rank-sub">${fmtUsd(positive(row.cost_usd))} · ${positive(row.turns ?? row.turn_count)} 轮</span>`}</span>${creditsBadge}${renderModelCachePill(row)}</span>
              </div>
              <div class="rank-bar-track" aria-hidden="true"><div class="rank-bar-fill" style="width:${Math.max(2, Math.min(100, positive(row[field]) / maxVal * 100)).toFixed(1)}%"></div></div>
            </div>`;
          }).join('')}</div>`
        : '<p class="quota-note">暂无模型用量</p>';
      const bill = `<details class="usage-bill-details usage-rank-bill">
        <summary class="usage-bill-sum"><h4>查看单价明细表</h4><span class="usage-bill-hint"><span>${escapeHtml(scope.label)} · ${models.length} 个模型</span><span class="usage-bill-act" aria-hidden="true"></span></span></summary>
        ${modelBill(models)}
      </details>`;
      bodyHtml = `${rowsHtml}${moreBtn}${bill}`;
    } else if (tab === 'engine') {
      const field = engines.some(row => positive(row.cost_usd)) ? 'cost_usd' : 'tokens';
      const valueOf = row => field === 'cost_usd' ? positive(row.cost_usd) : positive(row.tokens ?? row.total_tokens);
      const sorted = engines.slice().sort((first, second) => valueOf(second) - valueOf(first));
      const top = sorted.slice(0, visibleCount);
      const maxVal = valueOf(top[0]) || 1;
      const rowsHtml = top.length
        ? `<div class="model-rank usage-rank-engines">${top.map((row, index) => {
            const rawEngine = String(row.engine || '').trim();
            const engineLabel = String((typeof cleanEngineTitle === 'function' ? cleanEngineTitle(rawEngine) : rawEngine) || rawEngine || '未知服务').trim();
            const tokens = positive(row.tokens ?? row.total_tokens);
            const cost = positive(row.cost_usd);
            const turns = positive(row.turns ?? row.turn_count ?? row.calls);
            const creditsBadge = renderCreditsBadge(rawEngine, row, usageData);
            return `
            <div class="rank-row" data-usage-engine-row="${escapeHtml(rawEngine)}">
              <div class="rank-top">
                <span class="rank-name"><strong>${index + 1}. ${escapeHtml(engineLabel)}</strong>${rawEngine && rawEngine !== engineLabel ? ` <small>${escapeHtml(rawEngine)}</small>` : ''}</span>
                <span class="rank-meta"><span class="rank-figures">${field === 'cost_usd'
                  ? `<b class="rank-lead">${fmtUsd(cost)}</b><span class="rank-sub">${fmtTokens(tokens)} Tokens · ${turns} 轮</span>`
                  : `<b class="rank-lead">${fmtTokens(tokens)} Tokens</b><span class="rank-sub">${fmtUsd(cost)} · ${turns} 轮</span>`}</span>${creditsBadge}</span>
              </div>
              <div class="rank-bar-track" aria-hidden="true"><div class="rank-bar-fill" style="width:${Math.max(2, Math.min(100, valueOf(row) / maxVal * 100)).toFixed(1)}%"></div></div>
            </div>`;
          }).join('')}</div>`
        : '<p class="quota-note">所选时间范围内暂无服务用量</p>';
      bodyHtml = `${rowsHtml}${moreBtn}`;
    } else {
      const rows = accounts.slice(0, visibleCount);
      bodyHtml = rows.length
        ? `<div class="usage-rank-accounts">${rows.map((row, index) => {
            const untracked = String(row?.account_id || '') === '__untracked__' || String(row?.account_name || '') === '__untracked__';
            const label = untracked ? '未归属历史' : usageAccountDisplayLabel(row, usageData);
            const engine = String(cleanEngineTitle(row.engine || '') || '').trim();
            const total = positive(row.total_tokens);
            const calls = positive(row.calls);
            const modelRows = (Array.isArray(row.models) ? row.models.filter(Boolean) : [])
              .slice()
              .sort((a, b) => positive(b.total_tokens) - positive(a.total_tokens));
            const modelsHtml = modelRows.length
              ? modelRows.map(m => {
                  const rawModel = String(m.model || '默认');
                  const friendlyModel = formatFriendlyModelName(rawModel, m.display_name || m.model_label);
                  const modelInput = fmtTokens(m.input_tokens || 0);
                  const modelCached = fmtTokens(m.cached_tokens || 0);
                  const modelOutput = fmtTokens(m.output_tokens || 0);
                  const modelTotal = fmtTokens(m.total_tokens || 0);
                  const modelRowParts = [
                    `<span class="usage-by-account-model-fig is-in" title="${escapeHtml(`输入 Token ${modelInput}（含缓存命中 ${modelCached}）`)}"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">输入</span> <b class="mono">${escapeHtml(modelInput)}</b></span>`,
                    `<span class="usage-by-account-model-fig is-cache" title="${escapeHtml(`缓存命中 Token ${modelCached}（复用已有上下文前缀）`)}"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">缓存</span> <b class="mono">${escapeHtml(modelCached)}</b></span>`,
                    `<span class="usage-by-account-model-fig is-out" title="${escapeHtml(`输出 Token ${modelOutput}`)}"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">输出</span> <b class="mono">${escapeHtml(modelOutput)}</b></span>`,
                  ];
                  // 思考推理为独立上报字段，仅在有值时单独展示，不并入输出，也不写成输出子集。
                  if (positive(m.reasoning_tokens) > 0) {
                    const modelReasoning = fmtTokens(m.reasoning_tokens);
                    modelRowParts.push(`<span class="usage-by-account-model-fig is-think" title="${escapeHtml(`思考推理 Token ${modelReasoning}（独立上报字段，模型思维链消耗，非输出子集）`)}"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">思考</span> <b class="mono">${escapeHtml(modelReasoning)}</b></span>`);
                  }
                  modelRowParts.push(`<span class="usage-by-account-model-fig is-total" title="${escapeHtml(`总 Token ${modelTotal}（输入 + 输出，缓存命中包含在输入内）`)}"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">总计</span> <b class="mono">${escapeHtml(modelTotal)}</b></span>`);
                  return `<div class="usage-by-account-model-row"><span class="usage-by-account-model-name" title="${escapeHtml(rawModel)}">${escapeHtml(friendlyModel)}</span>${modelRowParts.join('')}</div>`;
                }).join('')
              : '<div class="usage-by-account-empty">暂无模型明细</div>';
            return `<details class="usage-rank-account${untracked ? ' is-untracked' : ''}">
              <summary class="usage-rank-account-row">
                <span class="usage-rank-account-main"><span class="usage-rank-account-rank">${index + 1}</span>${engine ? `<span class="usage-by-account-engine">${escapeHtml(engine)}</span>` : ''}<strong class="usage-by-account-name">${escapeHtml(label)}</strong></span>
                <span class="usage-rank-account-figures"><span class="mono">${fmtTokens(total)} Tokens</span><small>${calls} 次调用</small></span>
              </summary>
              <div class="usage-by-account-models">${modelsHtml}</div>
            </details>`;
          }).join('')}</div>`
        : '<p class="quota-note">所选时间范围内暂无账号 Token 记录</p>';
      bodyHtml += moreBtn;
    }
    return {scope, bodyHtml};
  }
  // 消耗排行不渲染空引擎标签，避免模型名/账号名后留下无文字的灰色胶囊。
  function renderUsageRankingCard(an, fallbackModels = [], usageData = currentUsageAnalytics()) {
    const {scope, bodyHtml} = renderUsageRankingContent(an, fallbackModels, usageData);
    const tab = usageRankTab();
    return `
      <section class="chart-card usage-ranking-card" aria-label="消耗排行">
        <div class="usage-ranking-head">
          <div class="breakdown-sec-title"><span>消耗排行</span><span class="usage-badge usage-scope-badge">${escapeHtml(scope.label)}</span></div>
          <div class="effort-pills is-seg-group usage-rank-tabs" role="tablist" aria-label="排行维度">
            ${[['model', '按模型'], ['engine', '按服务'], ['account', '按账号']].map(([id, label]) =>
              `<button type="button" class="mini-seg ${tab === id ? 'is-active' : ''}" data-usage-rank-tab="${id}" role="tab" aria-selected="${tab === id}" aria-pressed="${tab === id}">${label}</button>`).join('')}
          </div>
        </div>
        <div class="usage-ranking-body" style="display:contents">${bodyHtml}</div>
      </section>`;
  }
  function syncUsageRankTabsDom(card, tab = usageRankTab()) {
    for (const btn of card?.querySelectorAll?.('[data-usage-rank-tab]') || []) {
      const active = (btn.dataset?.usageRankTab ?? btn.getAttribute?.('data-usage-rank-tab')) === tab;
      if (btn.classList?.contains?.('is-active') !== active) btn.classList?.toggle?.('is-active', active);
      if (btn.getAttribute?.('aria-selected') !== String(active)) btn.setAttribute?.('aria-selected', String(active));
      if (btn.getAttribute?.('aria-pressed') !== String(active)) btn.setAttribute?.('aria-pressed', String(active));
    }
  }
  // 返回 false 表示稳定骨架尚未挂载，由调用方回退到整卡渲染。
  function updateUsageRankingDom(root, an, fallbackModels = [], usageData = currentUsageAnalytics()) {
    const card = root?.matches?.('.usage-ranking-card') ? root : root?.querySelector?.('.usage-ranking-card');
    const body = card?.querySelector?.('.usage-ranking-body');
    const badge = card?.querySelector?.('.usage-scope-badge');
    if (!card || !body || !badge) return false;
    const {scope, bodyHtml} = renderUsageRankingContent(an, fallbackModels, usageData);
    badge.innerHTML = escapeHtml(scope.label);
    syncUsageRankTabsDom(card);
    body.innerHTML = bodyHtml;
    return true;
  }
  function redrawUsageRanking() {
    const body = usageBody();
    const el = body?.querySelector?.('#usageScopeDetails');
    if (!el) { redrawUsageView(); return; }
    const prevScrollTop = body && typeof body.scrollTop === 'number' ? body.scrollTop : null;
    const detailsState = captureUsageDetailsState(el);
    const previousNumbers = captureUsageNumbers(el);
    const an = currentUsageAnalytics();
    const updated = updateUsageRankingDom(el, an, state.usageCache?.by_model, an);
    if (!updated) el.innerHTML = renderUsageRankingCard(an, state.usageCache?.by_model, an);
    restoreUsageDetailsState(el, detailsState);
    syncUsageMotionNumbers(el, previousNumbers);
    syncMotionSliders();
    if (prevScrollTop !== null) body.scrollTop = prevScrollTop;
  }
  function setUsageRankTab(tab) {
    if (!['model', 'account', 'engine'].includes(tab)) return;
    state.usageRankTab = tab;
    redrawUsageRanking();
  }
  function toggleUsageRankMore(tab) {
    if (!['model', 'account', 'engine'].includes(tab)) return;
    state.usageRankShowAll ||= {};
    state.usageRankShowAll[tab] = !state.usageRankShowAll[tab];
    redrawUsageRanking();
  }

  const officialId = 'custom_openai_official';
  const openAIBase = 'https://api.openai.com/v1';

  const gatewayProtocols = [['openai', 'OpenAI /v1'], ['openai-responses', 'OpenAI Responses'], ['anthropic', 'Anthropic /messages']];
  const gatewayEngines = {codex: 'Codex', claude: 'Claude Code', droid: 'Factory Droid', pi: 'Pi'};

  function normalizeGatewayProtocol(protocol){
    return ['codex','responses'].includes(protocol)?'openai-responses':protocol || 'openai';
  }

  function compatibleGatewayEngines(protocol){
    const allowed=normalizeGatewayProtocol(protocol)==='anthropic'?['claude','droid','pi']:['codex','droid','pi'];
    return allowed.map(id=>[id,gatewayEngines[id]]);
  }

  function renderProviderMountFields(protocol,draft){
    const engines=compatibleGatewayEngines(protocol);
    const choices=[...engines,['','暂不挂载，仅存凭据池']];
    const selected=choices.some(([id])=>id===draft.bind_engine)?draft.bind_engine:engines[0][0];
    return `<div class="provider-mount-fields">
      ${gatewayChoices('保存后挂载到 CLI','bind_engine',choices,selected)}
      <label><input name="bind_activate" type="checkbox" ${draft.bind_activate!==false?'checked':''} ${selected?'':'disabled'}> 挂载后立即启用</label>
    </div>`;
  }

  // gatewayChoices 渲染原生 radio 的 label 胶囊组，切态不靠 aria-pressed/is-active：data-mc-no-slider 阻止滑块引擎接管。
  function gatewayChoices(label, name, choices, current) {
    return `<fieldset class="gw-choices"><legend>${label}</legend><div class="effort-pills" data-mc-no-slider>${choices.map(([value, text]) =>
      `<label class="mini-seg is-radio-pill"><input class="sr-only-radio" type="radio" name="${name}" value="${escapeHtml(value)}" ${value === current ? 'checked' : ''}><span>${escapeHtml(text)}</span></label>`
    ).join('')}</div></fieldset>`;
  }

  function gatewayStatus(gateway) {
    const status = !gateway ? '待发现' : gateway.ok ? '在线' : gateway.partial ? '部分可用' : '离线';
    return `<span class="gw-status ${gateway?.ok ? 'is-online' : gateway ? 'is-warn' : ''}">${status}</span>`;
  }

  function gatewayNumber(n, format = String) {
    return Number.isFinite(n) ? format(n) : '—';
  }

  // 轻状态圆点：与用量卡片胶囊保持同一状态语义，供页签与面板标题复用。
  function gatewayDot(gateway) {
    const status = !gateway ? '待发现' : gateway.ok ? '在线' : gateway.partial ? '部分可用' : '离线';
    const tone = gateway?.ok ? ' is-online' : gateway ? ' is-warn' : '';
    return `<span class="gw-dot${tone}" role="img" aria-label="${status}" title="${status}"></span>`;
  }

  const gatewayKeyStatus = key => key.off ? '已停用' : '已启用';
  function gatewayKeyLabel(key) {
    return [key.name, key.masked || '••••', gatewayKeyStatus(key)].join(' · ');
  }

  function gatewayDefaultProtocol(group) {
    return group?.platform?.toLowerCase() === 'anthropic' ? 'anthropic' : 'openai';
  }

  function gatewayGroupLabel(group) {
    const base = [group?.name || group?.id || '未命名分组', group?.platform || '未知平台', `${gatewayNumber(group?.rate_multiplier)}×`].join(' · ');
    return group?.status && group.status !== 'active' ? `${base}（未激活）` : base;
  }

  // 单行分段控件：原生 radio 保留 name/value 语义，CSS 通过 :has(input:checked) 呈现选中态。
  function gatewaySegment(name, choices, current, ariaLabel) {
    const values = choices.map(([value]) => value);
    const selected = values.includes(current) ? current : values[0];
    return `<div class="gw-seg" role="radiogroup" aria-label="${escapeHtml(ariaLabel)}" data-mc-no-slider>${choices.map(([value, text]) =>
      `<label class="gw-seg-item"><input class="sr-only-radio" type="radio" name="${escapeHtml(name)}" value="${escapeHtml(value)}" ${value === selected ? 'checked' : ''}><span>${escapeHtml(text)}</span></label>`
    ).join('')}</div>`;
  }

  // 入口地址预览条：data 属性保存双入口真实地址，切换时由事件层只改文本避免重绘跳动。
  function gatewayEndpointBar(localUrl, publicUrl, mode) {
    const url = mode === 'public' ? publicUrl : localUrl;
    return `<div class="gw-endpoint-bar" data-gw-endpoint-bar data-gw-local-url="${escapeHtml(localUrl)}" data-gw-public-url="${escapeHtml(publicUrl)}">
      <code class="gw-endpoint-url mono" title="${escapeHtml(url)}">${escapeHtml(url)}</code>
      <button type="button" class="copy-btn gw-copy-btn" data-gw-copy-url="${escapeHtml(url)}">复制</button>
    </div>`;
  }

  // 内置网关可见性：仅已在线、已显式配置、已导入渠道或存在导入来源渠道时展示；未部署/已移走默认隐藏。
  function isBuiltinGatewayVisible(kind, row, hasImportedOverride = null) {
    if (!row) return false;
    if (row.ok === true || row.configured === true || Number(row.imported_count || 0) > 0) return true;
    return Boolean(hasImportedOverride ?? hasImportedGatewayProvider(kind));
  }

  function renderGatewayDiscover() {
    const data = state.gatewayDiscover, mag = data?.magpie, sub = data?.sub2api;
    const generic = (Array.isArray(data?.generic) ? data.generic : []).filter(item => item && item.id);
    const plugin = data?.plugin_config || state.gatewayPluginConfig || {};
    const keys = mag?.caller_keys || [], groups = sub?.groups || [];
    const md = state.gatewayMagpieDraft || {}, sd = state.gatewaySubDraft || {};
    const selectedKey = keys.find(k => k.id === md.key_id) || keys[0];
    const group = groups.find(g => g.id === sd.group_id) || groups[0];
    const reuse = (state.customProviders || []).filter(p => p.has_key && p.id !== officialId);
    const reusable = reuse.find(p => p.id === sd.reuse_provider_id);
    const showMag = data ? isBuiltinGatewayVisible('magpie', mag) : false;
    const showSub = data ? isBuiltinGatewayVisible('sub2api', sub) : false;
    const showGeneric = generic.length > 0;
    const visibleTabs = data ? ['magpie', 'sub2api', 'generic'].filter(kind =>
      kind === 'magpie' ? showMag : kind === 'sub2api' ? showSub : showGeneric) : [];
    const visibleStatuses = [];
    if (showMag) visibleStatuses.push(mag);
    if (showSub) visibleStatuses.push(sub);
    if (showGeneric) visibleStatuses.push(...generic);
    // 整体状态只按可见网关聚合；已发现但无可见网关时为中性态，不沿用离线红点。
    const overall = data && visibleTabs.length
      ? {ok: visibleStatuses.every(s => s.ok), partial: visibleStatuses.some(s => s.ok || s.partial)}
      : null;
    const overallHtml = data && !visibleTabs.length
      ? '<span class="gw-status is-idle">未发现</span>'
      : gatewayStatus(overall);
    const err = g => g?.error ? `<p class="gw-notice">${escapeHtml(g.error)}</p>` : '';
    const protocolLabel = protocol => gatewayProtocols.find(([id]) => id === normalizeGatewayProtocol(protocol))?.[1] || 'OpenAI /v1';
    const protocolIds = gatewayProtocols.map(([id]) => id);
    const pickProtocol = value => {
      const normalized = normalizeGatewayProtocol(value);
      return protocolIds.includes(normalized) ? normalized : 'openai';
    };
    // 入口地址默认值：Magpie 补齐公网地址，Sub2API 沿用插件配置中的本机/公网入口。
    const magpieLocalUrl = String(mag?.local_url || plugin.magpie_url || 'http://127.0.0.1:3425/v1');
    const magpiePublicUrl = String(plugin.magpie_public_url || 'https://magpie.example.com/v1');
    const sub2LocalUrl = String(plugin.sub2api_local_url || 'http://127.0.0.1:8080/v1');
    const sub2PublicUrl = String(plugin.sub2api_public_url || 'https://api.example.com/v1');
    const magEndpoint = md.endpoint_mode === 'public' ? 'public' : 'local';
    const magPublicShareHint = Boolean(mag?.ok && (mag?.lan === false || mag?.tunnels === false));
    const subEndpoint = sd.endpoint_mode === 'public' ? 'public' : 'local';
    const subKeySource = sd.key_source === 'reuse' ? 'reuse' : 'new';
    const magProtocol = pickProtocol(md.protocol);
    const subProtocol = pickProtocol(group && sd.group_id === group.id && sd.protocol ? sd.protocol : gatewayDefaultProtocol(group));
    let activeTab = '';
    if (visibleTabs.length) {
      activeTab = visibleTabs.includes(state.gatewayDiscoverTab) ? state.gatewayDiscoverTab : visibleTabs[0];
      if (state.gatewayDiscoverTab !== activeTab) state.gatewayDiscoverTab = activeTab;
    }
    const feedback = state.gatewayError || (state.gatewayBusy ? '正在处理…' : state.gatewayDiscoverLoading ? '正在发现网关…' : '');
    const discovering = state.gatewayBusy || state.gatewayDiscoverLoading;
    // Magpie 摘要：模型、密钥与分组数量单行克制展示。
    const magSummary = [`${gatewayNumber(mag?.model_count)} 个模型`, `${keys.length} 个密钥`,
      positive(mag?.group_count) > 0 ? `${gatewayNumber(mag.group_count)} 个分组` : ''].filter(Boolean).join(' · ');
    // Sub2API 健康摘要：只保留正常与实时 RPM，非零异常另行以柔和告警标签呈现。
    const health = sub?.health || {};
    const healthSummary = [Number.isFinite(health.normal) ? `正常 ${gatewayNumber(health.normal)}` : '',
      Number.isFinite(health.rpm) ? `实时 ${gatewayNumber(health.rpm)} RPM` : '实时 RPM —'].filter(Boolean).join(' · ');
    const healthAlerts = [['限流', health.ratelimit, 'is-warn'], ['过载', health.overload, 'is-warn'], ['异常', health.error, 'is-err']]
      .filter(([, n]) => positive(n) > 0);
    const healthAlertHtml = healthAlerts.map(([label, n, tone]) =>
      `<span class="gw-health-alert ${tone}">${label} ${gatewayNumber(n)}</span>`).join('');
    const subAnomalies = healthAlerts.reduce((sum, [, n]) => sum + positive(n), 0);
    const magKeysField = keys.length
      ? `<select name="key_id" class="clean-input gw-select">${keys.map(k =>
          `<option value="${escapeHtml(k.id)}" ${selectedKey && k.id === selectedKey.id ? 'selected' : ''}>${escapeHtml(gatewayKeyLabel(k))}</option>`).join('')}</select>`
      : '<span class="gw-muted">暂无可导入的调用密钥</span>';
    const subGroupsField = groups.length
      ? `<select name="group_id" class="clean-input gw-select">${groups.map(g =>
          `<option value="${escapeHtml(g.id)}" ${group && g.id === group.id ? 'selected' : ''}>${escapeHtml(gatewayGroupLabel(g))}</option>`).join('')}</select>`
      : '<span class="gw-muted">暂无可导入的分组</span>';
    const reuseField = reuse.length
      ? `<select name="reuse_provider_id" class="clean-input gw-select">${reuse.map(p =>
          `<option value="${escapeHtml(p.id)}" ${reusable && p.id === reusable.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select>`
      : '<span class="gw-muted">暂无带 Key 的自定义渠道</span>';
    const genericRows = generic.map(item => `<div class="gw-generic-row">
        <div class="gw-generic-main">
          <div class="gw-generic-title">${gatewayDot({ok: item.ok})}<strong>${escapeHtml(item.name || item.id)}</strong></div>
          <code class="gw-generic-url mono" title="${escapeHtml(item.url || '')}">${escapeHtml(item.url || '')}</code>
          <span class="gw-generic-meta">${gatewayNumber(item.model_count)} 个模型 · ${escapeHtml(protocolLabel(item.protocol))}${positive(item.imported_count) > 0 ? ` · 已导入 ${gatewayNumber(item.imported_count)} 个渠道` : ''}</span>
          ${item.error ? `<p class="gw-notice">${escapeHtml(item.error)}</p>` : ''}
        </div>
        <button type="button" class="soft-btn is-sm" data-gw-import-local="${escapeHtml(item.id)}" ${state.gatewayBusy ? 'disabled' : ''}>一键导入</button>
      </div>`).join('');
    // 仅渲染可见网关的页签，未部署或已移走的内置网关不出现红点页签。
    const magTab = `<button type="button" class="gw-tab${activeTab === 'magpie' ? ' is-active' : ''}" role="tab" id="gwTabMagpie" data-gw-tab="magpie" aria-selected="${activeTab === 'magpie'}" aria-controls="gwPanelMagpie" tabindex="${activeTab === 'magpie' ? '0' : '-1'}"><span>Magpie</span>${gatewayDot(mag)}</button>`;
    const subTab = `<button type="button" class="gw-tab${activeTab === 'sub2api' ? ' is-active' : ''}" role="tab" id="gwTabSub2api" data-gw-tab="sub2api" aria-selected="${activeTab === 'sub2api'}" aria-controls="gwPanelSub2api" tabindex="${activeTab === 'sub2api' ? '0' : '-1'}"><span>Sub2API</span>${gatewayDot(sub)}${subAnomalies > 0 ? `<span class="gw-tab-badge" title="限流 / 过载 / 异常合计">${gatewayNumber(subAnomalies)}</span>` : ''}</button>`;
    const genericTab = `<button type="button" class="gw-tab${activeTab === 'generic' ? ' is-active' : ''}" role="tab" id="gwTabGeneric" data-gw-tab="generic" aria-selected="${activeTab === 'generic'}" aria-controls="gwPanelGeneric" tabindex="${activeTab === 'generic' ? '0' : '-1'}"><span>通用网关</span><span class="gw-tab-count">${gatewayNumber(generic.length)}</span></button>`;
    const tabs = visibleTabs.length ? `<div class="gw-tabs" role="tablist" aria-label="本机网关类型" data-mc-no-slider>
        ${showMag ? magTab : ''}${showSub ? subTab : ''}${showGeneric ? genericTab : ''}
      </div>` : '';
    const magPanel = `<form class="gw-panel" data-gw-form="magpie" data-gw-panel="magpie" id="gwPanelMagpie" role="tabpanel" aria-labelledby="gwTabMagpie" ${activeTab === 'magpie' ? '' : 'hidden'}>
        <div class="gw-panel-head">
          <div class="gw-panel-title"><h5>Magpie</h5>${gatewayDot(mag)}</div>
          <div class="gw-panel-meta">${magSummary}</div>
        </div>
        ${err(mag)}
        <div class="gw-form-grid">
          <label class="gw-field-row">
            <span class="gw-field-label">调用密钥</span>
            <span class="gw-field-control">${magKeysField}</span>
          </label>
          <div class="gw-field-row">
            <span class="gw-field-label">接入入口</span>
            <div class="gw-field-control">
              ${gatewaySegment('endpoint_mode', [['local', '本机直连'], ['public', '公网地址']], magEndpoint, 'Magpie 接入入口')}
              ${gatewayEndpointBar(magpieLocalUrl, magpiePublicUrl, magEndpoint)}
              ${magPublicShareHint ? `<p class="gw-notice" data-gw-public-share-hint="magpie"${magEndpoint === 'public' ? '' : ' hidden'}>当前 Magpie 未开启共享或隧道，公网地址可能返回 403；建议改用本机直连，或在 Magpie「网络与共享」中开启共享。</p>` : ''}
            </div>
          </div>
          <div class="gw-field-row">
            <span class="gw-field-label">接口协议</span>
            <div class="gw-field-control">${gatewaySegment('protocol', gatewayProtocols, magProtocol, 'Magpie 接口协议')}</div>
          </div>
        </div>
        <div class="gw-panel-foot">
          ${positive(mag?.imported_count) > 0 ? `<span class="gw-panel-foot-note">已导入 ${gatewayNumber(mag.imported_count)} 个渠道</span>` : ''}
          <button class="solid-btn" ${!selectedKey || state.gatewayBusy ? 'disabled' : ''}>一键导入 Magpie</button>
        </div>
      </form>`;
    const subPanel = `<form class="gw-panel" data-gw-form="sub2api" data-gw-panel="sub2api" id="gwPanelSub2api" role="tabpanel" aria-labelledby="gwTabSub2api" ${activeTab === 'sub2api' ? '' : 'hidden'}>
        <div class="gw-panel-head">
          <div class="gw-panel-title"><h5>Sub2API</h5>${gatewayDot(sub)}</div>
          <div class="gw-panel-meta"><span class="gw-health-summary">${healthSummary}</span>${healthAlertHtml}</div>
        </div>
        ${err(sub)}
        <div class="gw-form-grid">
          <label class="gw-field-row">
            <span class="gw-field-label">渠道分组</span>
            <span class="gw-field-control">${subGroupsField}</span>
          </label>
          <div class="gw-field-row">
            <span class="gw-field-label">接入入口</span>
            <div class="gw-field-control">
              ${gatewaySegment('endpoint_mode', [['local', '本机直连'], ['public', '公网地址']], subEndpoint, 'Sub2API 接入入口')}
              ${gatewayEndpointBar(sub2LocalUrl, sub2PublicUrl, subEndpoint)}
            </div>
          </div>
          <div class="gw-field-row">
            <span class="gw-field-label">接口协议</span>
            <div class="gw-field-control">${gatewaySegment('protocol', gatewayProtocols, subProtocol, 'Sub2API 接口协议')}</div>
          </div>
          <div class="gw-field-row">
            <span class="gw-field-label">密钥来源</span>
            <div class="gw-field-control">${gatewaySegment('key_source', [['new', '输入新 Key'], ['reuse', '复用已有渠道']], subKeySource, 'Sub2API 密钥来源')}</div>
          </div>
          <label class="gw-field-row" data-gw-key="new" ${subKeySource !== 'new' ? 'hidden' : ''}>
            <span class="gw-field-label">API Key</span>
            <span class="gw-field-control"><input name="api_key" type="password" class="clean-input" autocomplete="new-password" placeholder="粘贴 Sub2API Key" ${subKeySource === 'new' ? 'required' : 'disabled'}></span>
          </label>
          <label class="gw-field-row" data-gw-key="reuse" ${subKeySource !== 'reuse' ? 'hidden' : ''}>
            <span class="gw-field-label">复用渠道</span>
            <span class="gw-field-control">${reuseField}</span>
          </label>
        </div>
        <div class="gw-panel-foot">
          ${positive(sub?.imported_count) > 0 ? `<span class="gw-panel-foot-note">已导入 ${gatewayNumber(sub.imported_count)} 个渠道</span>` : ''}
          <button class="solid-btn" ${!group || state.gatewayBusy ? 'disabled' : ''}>一键导入 Sub2API</button>
        </div>
      </form>`;
    const genericPanel = generic.length ? `<div class="gw-panel gw-generic-panel" data-gw-panel="generic" id="gwPanelGeneric" role="tabpanel" aria-labelledby="gwTabGeneric" ${activeTab === 'generic' ? '' : 'hidden'}>
        <div class="gw-generic-list">${genericRows}</div>
      </div>` : '';
    // 无任何可见网关时展示克制的中性空态与添加引导，不渲染离线面板或失败提示。
    const emptyState = `<p class="gw-muted gw-discover-empty">未检测到本机网关。若本机运行 Ollama、LM Studio 或独立 Magpie，可在下方「通用本机网关配置」添加；若接入自托管面板，可在「插件配置」填写地址后点击「发现/刷新」。</p>`;
    return `<div class="gw-discover">
      <div class="gw-discover-head">
        <div class="gw-discover-title"><h4>本机网关对接</h4>${overallHtml}</div>
        <button type="button" class="soft-btn is-sm gw-discover-btn" data-gw-action="discover" ${discovering ? 'disabled' : ''}>${discovering ? '发现中…' : '↻ 发现/刷新'}</button>
      </div>
      <div class="gw-feedback" role="status">${escapeHtml(feedback)}</div>
      ${data ? (visibleTabs.length ? `${tabs}
      <div class="gw-surface">${showMag ? magPanel : ''}${showSub ? subPanel : ''}${genericPanel}</div>` : emptyState) : ''}
    </div>`;
  }

  // 入口切换时同步 Magpie 公网共享提示显隐，只改 hidden 不重绘表单，避免布局抖动。
  if (typeof syncGatewayEndpointPreview === 'function' && !syncGatewayEndpointPreview.__gwShareHintWrapped) {
    const originalSyncGatewayEndpointPreview = syncGatewayEndpointPreview;
    syncGatewayEndpointPreview = function (form) {
      originalSyncGatewayEndpointPreview(form);
      if (form?.dataset?.gwForm !== 'magpie') return;
      const hint = form.querySelector?.('[data-gw-public-share-hint="magpie"]');
      if (!hint) return;
      const mode = (form.elements?.endpoint_mode && form.elements.endpoint_mode.value) || 'local';
      hint.hidden = mode !== 'public';
    };
    syncGatewayEndpointPreview.__gwShareHintWrapped = true;
  }

  function renderGatewayBindings(p) {
    const badges = [];
    for (const [engine, accounts] of Object.entries(state.gatewayBindings || {})) {
      for (const [id, row] of Object.entries(accounts)) {
        if (row.provider_id === p.id) badges.push(`<span class="gw-chip gw-binding">${escapeHtml(gatewayEngines[engine] || engine)} · ${escapeHtml(row.name)}
          ${compatibleGatewayEngines(p.protocol).some(([id]) => id !== engine) ? `<button type="button" class="soft-btn is-sm is-accent" data-gw-action="rebind" data-provider="${escapeHtml(p.id)}" data-engine="${escapeHtml(engine)}" data-account="${escapeHtml(id)}">换绑</button>` : ''}
          <button type="button" class="soft-btn is-sm" data-gw-action="unbind" data-engine="${escapeHtml(engine)}" data-account="${escapeHtml(id)}">解绑</button></span>`);
      }
    }
    const d = state.gatewayBindModal;
    return `${badges.length ? `<div class="gw-chips">${badges.join('')}</div>` : ''}${d?.provider_id === p.id ? renderGatewayBindForm(p, d) : ''}`;
  }

  // 渠道卡片与账号管理行共用同一套挂载、换绑表单，避免交互和字段语义分叉。
  function renderGatewayBindForm(p, d) {
    const rebind = d.mode === 'rebind';
    const engines = rebind
      ? compatibleGatewayEngines(p.protocol).filter(([id]) => id !== d.from_engine)
      : compatibleGatewayEngines(p.protocol);
    const selectedEngine = engines.some(([id]) => id === d.engine) ? d.engine : engines[0]?.[0] || d.engine;
    return `<form class="gw-block gw-bind-form" data-gw-form="bind">
      ${gatewayChoices(rebind ? '换绑目标 CLI' : '挂载目标', 'engine', engines, selectedEngine)}
      ${p.models?.length
        ? gatewayChoices('模型', 'model', p.models.map(m => [m, m]), d.model)
        : `<label><span class="field-label">模型</span><input name="model" class="clean-input" value="${escapeHtml(d.model || '')}"></label>`}
      ${rebind
        ? `<input type="hidden" name="name" value="${escapeHtml(d.name || '')}">`
        : `<label><span class="field-label">账号备注</span><input name="name" class="clean-input" maxlength="48" value="${escapeHtml(d.name || '')}" required></label>`}
      <label><input name="activate" type="checkbox" ${d.activate !== false ? 'checked' : ''}> ${rebind ? '换绑后立即启用并同步默认子代理' : '挂载后立即切换到此账号'}</label>
      <div class="gw-chips"><button class="solid-btn">${rebind ? '确认换绑' : '确认挂载'}</button>
      <button type="button" class="soft-btn" data-gw-action="cancel-bind">取消</button></div>
    </form>`;
  }

  // 已导入渠道以自定义渠道的 gateway 来源为准；空来源表示任意本机网关。
  function hasImportedGatewayProvider(source = '') {
    const wanted = String(source || '').toLowerCase();
    const providers = Array.isArray(state.customProviders) ? state.customProviders : [];
    return providers.some(provider => {
      const kind = String(provider?.source || '').toLowerCase();
      return (kind === 'magpie' || kind === 'sub2api') && (!wanted || kind === wanted);
    });
  }

  function showLocalGatewaysEnabled() {
    return state.uiPrefs?.show_local_gateways === true;
  }

  function renderGatewayUsageCards(gateways) {
    if (!gateways) return '';
    const {sub2api: sub, magpie: mag} = gateways;
    const generic = (Array.isArray(gateways.generic) ? gateways.generic : []).filter(item => item && item.id);
    const showAll = showLocalGatewaysEnabled();
    const showSub = Boolean(sub) && (Number(sub.imported_count || 0) > 0 || hasImportedGatewayProvider('sub2api') || (showAll && (sub.ok === true || sub.configured === true)));
    const showMag = Boolean(mag) && (Number(mag.imported_count || 0) > 0 || hasImportedGatewayProvider('magpie') || (showAll && (mag.ok === true || mag.configured === true)));
    // 默认关闭且没有已导入网关时彻底隐藏，旧本地快照也不能形成闪现。
    if (!showSub && !showMag && !generic.length) return '';
    const health = sub?.health || {}, st = sub?.today || {}, mt = mag?.today || {};
    const counts = value => gatewayNumber(value, n => n.toLocaleString('en-US'));
    const metric = (label, value, hint = '') => `<div><dt>${label}</dt><dd>${value}</dd>${hint}</div>`;
    const heading = (name, gateway, summary) => `<header class="gw-usage-head"><div><h5>${name}</h5>${gatewayStatus(gateway)}</div><small>${summary}</small></header>`;
    const imported = gateway => `<small>已导入 ${counts(gateway?.imported_count)} 个渠道</small>`;
    const summary = [Number.isFinite(health.normal) && `${counts(health.normal)} 正常`,
      Array.isArray(sub?.groups) && `${counts(sub.groups.length)} 分组`,
      Number.isFinite(health.rpm) ? `实时 ${counts(health.rpm)} RPM` : '实时 RPM —'].filter(Boolean).join(' · ');
    const alerts = [['限流', health.ratelimit], ['过载', health.overload], ['异常', health.error]]
      .filter(([, n]) => n > 0).map(([label, n]) => `<span class="gw-alert">${label} ${counts(n)}</span>`).join('');
    // 展示后端返回的全部账号，具体过滤由后端插件配置控制；明细默认折叠保持卡片紧凑。
    const subUsers = Array.isArray(sub?.users) ? sub.users : [];
    const userRows = subUsers.map(u =>
      `<div class="gw-user"><div class="gw-user-head"><b>${escapeHtml(String(u.name || '未命名账号').trim())}</b>${(u.subscriptions || []).map(s => `<span class="plan-pill">${escapeHtml(s.name)}</span>`).join('')}<strong class="gw-balance mono">余额 ${usageMoney(u.balance)}</strong></div>
        ${(u.subscriptions || []).flatMap(s => (s.windows || []).filter(w => Number.isFinite(w.limit) && w.limit > 0 && Number.isFinite(w.used)).map(w => {
          const period = {daily: '日额度', weekly: '周额度', monthly: '月额度'}[w.period] || '额度';
          return `<label class="gw-window"><span>${period} · ${usageMoney(w.used)} / ${usageMoney(w.limit, budgetLimit)}</span><progress max="${w.limit}" value="${Math.max(0, Math.min(w.used, w.limit))}"></progress></label>`;
        })).join('')}</div>`).join('');
    const usersFold = userRows
      ? `<div class="gw-users-block"><small class="gw-users-title">账号与窗口（${subUsers.length}）</small><div class="gw-user-list">${userRows}</div></div>`
      : '';
    const parts = [['输入', mt.input_tokens], ['输出', mt.output_tokens], ['缓存', mt.cache_tokens], ['推理', mt.reasoning_tokens]];
    const total = parts.some(([, n]) => Number.isFinite(n)) ? parts.reduce((sum, [, n]) => sum + positive(n), 0) : null;
    const keys = (mag?.caller_keys || []).map(k => `<li><b>${escapeHtml(k.name)}</b><code>${escapeHtml(k.masked || '••••')}</code><span>${gatewayKeyStatus(k)}</span></li>`).join('');
    const open = showMag && state.gwDetailOpen === true;
    const panel = open ? `<section class="gw-detail-panel" aria-label="Magpie 明细与密钥">
      <div class="gw-detail-panel-head"><strong>Magpie 明细与密钥</strong><button type="button" class="soft-btn is-sm" data-gw-detail-close aria-label="关闭 Magpie 明细">×</button></div>
      <div class="gw-detail-body"><div><h6>今日 Token 与错误明细</h6>
        <dl class="gw-detail-list">${parts.map(([label,n]) => metric(label+' Token', counts(n))).join('')}${metric('错误数', counts(mt.errors))}</dl></div>
        <div><h6>调用密钥</h6>${keys ? `<ul class="gw-key-list">${keys}</ul>` : '<small class="quota-note">暂无调用密钥</small>'}</div>
      </div></section>` : '';
    const cards = [];
    if (showSub) cards.push(`<article class="gw-usage-card">
        ${heading('Sub2API', sub, summary)}
        <dl class="gw-kpis">${metric('今日消耗', usageMoney(st.cost))}${metric('今日请求', counts(st.requests))}${metric('Tokens', gatewayNumber(st.tokens, fmtTokens))}</dl>
        ${alerts ? `<div class="gw-alerts">${alerts}</div>` : ''}
        <footer class="gw-usage-foot">${imported(sub)}${usersFold}</footer>
      </article>`);
    if (showMag) cards.push(`<article class="gw-usage-card${open ? ' is-editing' : ''}">
        ${heading('Magpie', mag, `已启用 ${counts(mag?.enabled)} · 已停用 ${counts(mag?.disabled)}`)}
        <dl class="gw-kpis">${metric('今日费用', usageMoney(mt.cost))}${metric('今日调用', counts(mt.requests), mt.errors > 0 ? `<small class="gw-alert">错误 ${counts(mt.errors)}</small>` : '')}${metric('Tokens', gatewayNumber(total, fmtTokens))}</dl>
        <footer class="gw-usage-foot gw-detail-foot">${imported(mag)}<button type="button" class="gw-detail-toggle" data-gw-detail-toggle="magpie" aria-expanded="${open}">${open ? '收起明细' : '明细与密钥'}</button></footer>
      </article>`);
    // 通用本机网关只保留状态、模型与导入数量，避免与 Sub2API 明细重复。
    for (const item of generic) {
      const label = escapeHtml(String(item.name || item.id));
      const proto = escapeHtml(gatewayProtocols.find(([id]) => id === normalizeGatewayProtocol(item.protocol))?.[1] || 'OpenAI /v1');
      cards.push(`<article class="gw-usage-card">
        ${heading(label, {ok: item.ok}, `${proto} · ${counts(item.model_count)} 个模型`)}
        <dl class="gw-kpis">${metric('在线状态', item.ok ? '在线' : '离线')}${metric('模型数', counts(item.model_count))}${metric('已导入', `${counts(item.imported_count)} 个渠道`)}</dl>
      </article>`);
    }
    return `<section class="gw-usage-section" aria-label="本机网关与中转额度">
      <div class="usage-sec-head"><h4>本机网关与中转额度</h4><button type="button" class="soft-btn is-sm" data-gw-action="settings">网关与渠道配置</button></div>
      <div class="gw-usage-grid${cards.length === 1 ? ' is-single' : ''}">${cards.join('')}</div>${panel}</section>`;
  }

  // 仅在最近可滚祖先容器内做局部滚位，绝不牵动页面或外层弹窗滚动。
  function scrollUsageChildIntoContainer(target) {
    if (!target) return;
    if (typeof scrollChildIntoContainer === 'function') {
      try { scrollChildIntoContainer(target); return; } catch (_) {}
    }
    const styleOf = el => {
      try {
        if (typeof getComputedStyle === 'function') return getComputedStyle(el);
      } catch (_) {}
      return el?.style || {};
    };
    const doc = typeof document !== 'undefined' ? document : null;
    let container = target.parentElement || target.parentNode || null;
    while (container && container !== doc?.body && container !== doc?.documentElement) {
      const style = styleOf(container);
      const overflowY = String(style?.overflowY || style?.overflow || '');
      const scrollHeight = Number(container.scrollHeight || 0);
      const clientHeight = Number(container.clientHeight || 0);
      if (/(auto|scroll|overlay)/.test(overflowY) && scrollHeight > clientHeight) {
        const rect = typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
        const box = typeof container.getBoundingClientRect === 'function' ? container.getBoundingClientRect() : null;
        if (rect && box) {
          const top = Number(container.scrollTop || 0);
          if (rect.top < box.top) container.scrollTop = Math.max(0, top + rect.top - box.top);
          else if (rect.bottom > box.bottom) container.scrollTop = top + rect.bottom - box.bottom;
        }
        return;
      }
      container = container.parentElement || container.parentNode || null;
    }
  }

  function setGatewayDetailOpen(open) {
    const body = usageBody(), section = body?.querySelector('.gw-usage-section');
    if (!section || !state.usageCache?.gateways) return;
    state.gwDetailOpen = open;
    section.outerHTML = renderGatewayUsageCards(state.usageCache.gateways);
    const target = body.querySelector(open ? '[data-gw-detail-close]' : '[data-gw-detail-toggle]');
    target?.focus?.({preventScroll:true});
    scrollUsageChildIntoContainer(target?.closest?.('.gw-detail-panel, .gw-usage-card'));
  }

  const budgetFields = {daily_limit_usd:'每日费用限额', total_limit_usd:'累计总限额'};
  const dollars = (value, digits, maximum = digits) => '$' + positive(value).toLocaleString('en-US', {minimumFractionDigits:digits, maximumFractionDigits:maximum});
  const budgetCost = value => dollars(value, value > 0 && value < 0.01 ? 4 : 2);
  const budgetMoney = budgetCost;
  const budgetLimit = value => Number.isInteger(Number(value)) ? dollars(value, 0) : budgetCost(value);
  function usageMoney(value, format = budgetCost) {
    if (value == null || !Number.isFinite(Number(value))) return '—';
    const precise = Number(value).toLocaleString('en-US', {maximumFractionDigits:6});
    return `<span title="精确金额：$${precise}">${format(value)}</span>`;
  }
  function presetMatches(value, preset) {
    return value === '' || preset === '' ? value === preset : Number(value) === Number(preset);
  }
  function appTimezoneInfo() {
    return state.timezone || {name:'Asia/Shanghai', offset_minutes:480, label:'东八区'};
  }
  // 时间只做应用时区的固定分钟偏移，绝不读取宿主机或浏览器本地时区。
  function budgetSinceDate(ts) {
    if (ts == null || ts === '') return null;
    let value;
    if (typeof ts === 'string') {
      const text = ts.trim();
      value = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : Date.parse(text) / 1000;
    } else {
      value = Number(ts);
    }
    if (!Number.isFinite(value)) return null;
    if (value > 1e12) value /= 1000;
    return new Date((value + appTimezoneInfo().offset_minutes * 60) * 1000);
  }
  function budgetSinceOffset() {
    const minutes = appTimezoneInfo().offset_minutes;
    const sign = minutes < 0 ? '-' : '+';
    const hours = String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0');
    return `${sign}${hours}:${String(Math.abs(minutes) % 60).padStart(2, '0')}`;
  }
  const budgetSincePad = value => String(value).padStart(2, '0');
  function formatBudgetSinceShort(ts) {
    const date = budgetSinceDate(ts), now = budgetSinceDate(Date.now() / 1000);
    if (!date || !now) return '—';
    const time = `${budgetSincePad(date.getUTCMonth() + 1)}-${budgetSincePad(date.getUTCDate())} ${budgetSincePad(date.getUTCHours())}:${budgetSincePad(date.getUTCMinutes())}`;
    return date.getUTCFullYear() === now.getUTCFullYear() ? time : `${date.getUTCFullYear()}-${time}`;
  }
  function formatBudgetSinceFull(ts) {
    const date = budgetSinceDate(ts);
    if (!date) return '—';
    return `${date.getUTCFullYear()}-${budgetSincePad(date.getUTCMonth() + 1)}-${budgetSincePad(date.getUTCDate())} ${budgetSincePad(date.getUTCHours())}:${budgetSincePad(date.getUTCMinutes())}:${budgetSincePad(date.getUTCSeconds())}`;
  }
  function formatBudgetSinceInput(ts) {
    const date = budgetSinceDate(ts);
    if (!date) return '';
    return `${date.getUTCFullYear()}-${budgetSincePad(date.getUTCMonth() + 1)}-${budgetSincePad(date.getUTCDate())}T${budgetSincePad(date.getUTCHours())}:${budgetSincePad(date.getUTCMinutes())}`;
  }
  function budgetSinceHint(form) {
    const mode = form.elements.total_limit_since_mode?.value || 'all';
    if (mode === 'now') return '保存后从当前时刻起累计，不扣历史已用';
    if (mode === 'custom') {
      const initial = (form.elements.total_limit_since_initial?.value || '').trim();
      const initialInput = (form.elements.total_limit_since_initial_input?.value || '').trim();
      const currentInput = (form.elements.total_limit_since_at?.value || '').trim();
      const label = appTimezoneInfo().label;
      if (initial && currentInput === initialInput) return `保留当前起算点（${label} ${formatBudgetSinceFull(Number(initial))}）`;
      return `按所选${label}时间起算`;
    }
    return '包含该渠道全部历史消费';
  }
  function renderBudgetInputs(values) {
    const hasTotal = positive(values.total_limit_usd) > 0;
    const hasInitialSince = Number.isFinite(Number(values.total_limit_since)) && Number(values.total_limit_since) > 0;
    const mode = values.total_limit_since_mode || (!hasTotal ? 'now' : (hasInitialSince ? 'custom' : 'all'));
    const initialTs = hasInitialSince ? String(Number(values.total_limit_since)) : '';
    const initialInput = hasInitialSince ? formatBudgetSinceInput(Number(values.total_limit_since)) : '';
    const currentInput = values.total_limit_since_at || initialInput || formatBudgetSinceInput(Date.now() / 1000);
    const tzLabel = appTimezoneInfo().label;
    const hint = {now:'保存后从当前时刻起累计，不扣历史已用',
      custom:hasInitialSince && currentInput === initialInput ? `保留当前起算点（${tzLabel} ${formatBudgetSinceFull(Number(initialTs))}）` : `按所选${tzLabel}时间起算`,
      all:'包含该渠道全部历史消费'}[mode];
    return `<div class="budget-inputs">${Object.entries(budgetFields).map(([field,label]) => {
      const value = String(values[field] ?? '');
      return `<div class="budget-field"><label><span class="field-label">${label} ($)</span>
        <input class="clean-input mono budget-amount" name="${field}" type="number" inputmode="decimal" step="any" min="0" placeholder="不限" value="${escapeHtml(value)}"></label>
        <div class="budget-presets" data-mc-slider-key="budget-preset-${field}" role="group" aria-label="${label}预设">${['5','10','50','100',''].map(n => {
          const active = presetMatches(value, n);
          return `<button type="button" class="mini-seg${active ? ' is-active' : ''}" aria-pressed="${active}" data-budget-field="${field}" data-budget-preset="${n}">${n ? '$'+n : '不限'}</button>`;
        }).join('')}</div></div>`;
    }).join('')}
      <div class="budget-since-group" data-budget-since-group${hasTotal ? '' : ' hidden'}>
        <div class="budget-since-head">
          <span class="field-label">累计限额起算时间</span>
          <span class="budget-since-hint" data-budget-since-hint>${escapeHtml(hint)}</span>
        </div>
        <div class="budget-since-modes" role="group" aria-label="累计限额起算方式">
          <button type="button" class="mini-seg${mode==='now'?' is-active':''}" aria-pressed="${mode==='now'}" data-budget-since-mode="now">${hasTotal ? '从现在重计' : '从现在起算'}</button>
          <button type="button" class="mini-seg${mode==='custom'?' is-active':''}" aria-pressed="${mode==='custom'}" data-budget-since-mode="custom">指定时间</button>
          <button type="button" class="mini-seg${mode==='all'?' is-active':''}" aria-pressed="${mode==='all'}" data-budget-since-mode="all">全部历史</button>
        </div>
        <input type="hidden" name="total_limit_since_mode" value="${escapeHtml(mode)}">
        <input type="hidden" name="total_limit_since_initial" value="${escapeHtml(initialTs)}">
        <input type="hidden" name="total_limit_since_initial_input" value="${escapeHtml(initialInput)}">
        <div class="budget-since-custom" data-budget-since-custom${mode==='custom' ? '' : ' hidden'}>
          <input class="clean-input mono budget-since-input" name="total_limit_since_at" type="datetime-local" value="${escapeHtml(currentInput)}" aria-label="累计限额起算时间（${escapeHtml(tzLabel)}）">
          <small class="budget-since-tz">${escapeHtml(tzLabel)}${appTimezoneInfo().name === 'Asia/Shanghai' ? '（UTC+8）' : ''}</small>
        </div>
      </div></div>`;
  }
  function syncBudgetSinceUi(form) {
    const group = form.querySelector('[data-budget-since-group]');
    const modeInput = form.elements.total_limit_since_mode;
    if (!group || !modeInput) return;
    const hasTotal = positive(form.elements.total_limit_usd?.value) > 0;
    const mode = modeInput.value;
    group.hidden = !hasTotal;
    for (const button of form.querySelectorAll('[data-budget-since-mode]')) {
      const active = button.dataset.budgetSinceMode === mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    const custom = form.querySelector('[data-budget-since-custom]');
    if (custom) custom.hidden = mode !== 'custom';
    const hint = form.querySelector('[data-budget-since-hint]');
    if (hint) hint.textContent = budgetSinceHint(form);
  }
  function readBudgetInputs(form) {
    const daily_limit_usd = form.elements.daily_limit_usd.value.trim() || null;
    const total_limit_usd = form.elements.total_limit_usd.value.trim() || null;
    if (!(positive(total_limit_usd) > 0) || !form.elements.total_limit_since_mode) return {daily_limit_usd, total_limit_usd};
    const mode = form.elements.total_limit_since_mode.value;
    let total_limit_since;
    if (mode === 'now') total_limit_since = 'now';
    else if (mode === 'all') total_limit_since = null;
    else if (mode === 'custom') {
      const at = (form.elements.total_limit_since_at?.value || '').trim();
      const initial = (form.elements.total_limit_since_initial?.value || '').trim();
      const initialInput = (form.elements.total_limit_since_initial_input?.value || '').trim();
      if (!at) throw new Error('请选择累计限额起算时间');
      // 未编辑时间时原样回传精确时间戳，避免 datetime-local 的分钟精度截断秒数。
      if (initial && at === initialInput) total_limit_since = Number(initial);
      else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at)) total_limit_since = `${at}:00${budgetSinceOffset()}`;
      else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(at)) total_limit_since = `${at}${budgetSinceOffset()}`;
      else total_limit_since = at;
    }
    return {daily_limit_usd, total_limit_usd, total_limit_since};
  }
  function budgetBadges(provider) {
    const limits = Object.entries(budgetFields).filter(([field])=>positive(provider[field]));
    return limits.length ? limits.map(([key,label])=>`<span class="subtle-tag mono">${label} ${usageMoney(provider[key], budgetLimit)}</span>`).join('') : '<span class="subtle-tag">未设预算</span>';
  }
  // 账号与渠道的单一绑定解析入口：实时事件快照优先，其次账号/渠道缓存中的最新结果。
  function resolveAccountProvider(acct, providers = null) {
    const pid = String(acct?.gateway_binding?.provider_id || acct?.provider_id || '').trim();
    if (!pid) return null;
    const list = Array.isArray(providers) ? providers : getWorkbenchProviders(state.usageCache);
    const provider = list.find(item => item && String(item.id) === pid);
    if (!provider) return null;
    const accountLive = acct?.remote_quota && typeof acct.remote_quota === 'object' && Object.hasOwn(acct.remote_quota, 'ok') ? acct.remote_quota : null;
    const providerLive = provider.remote_quota && typeof provider.remote_quota === 'object' && Object.hasOwn(provider.remote_quota, 'ok') ? provider.remote_quota : null;
    const live = usageProviderSnapshot(pid) || accountLive || providerLive;
    return {pid, provider, live, budget: provider.budget || provider};
  }
  function accountProviderContext(acct, providers = null) {
    const resolved = resolveAccountProvider(acct, providers);
    if (resolved) return resolved;
    const pid = String(acct?.gateway_binding?.provider_id || acct?.provider_id || '').trim();
    const accountLive = acct?.remote_quota && typeof acct.remote_quota === 'object' && Object.hasOwn(acct.remote_quota, 'ok') ? acct.remote_quota : null;
    if (!pid || (!accountLive && acct?.is_gateway_binding !== true)) return null;
    return {pid, provider: null, live: accountLive, budget: acct?.budget || {}};
  }
  function providerSupportsRemoteQuota(provider) {
    if (!provider) return false;
    return Boolean(usageProviderSnapshot(provider.id)
      || (provider.remote_quota && typeof provider.remote_quota === 'object' && Object.hasOwn(provider.remote_quota, 'ok'))
      || providerEffectiveRemoteQuota(provider).enabled);
  }
  function remoteQuotaRemainingPct(rq) {
    const num = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
    const remainingPct = num(rq?.remaining_pct);
    const usedPct = num(rq?.used_pct);
    const total = num(rq?.total), available = num(rq?.remaining);
    const raw = remainingPct !== null ? remainingPct
      : usedPct !== null ? 100 - usedPct
      : total !== null && total > 0 && available !== null ? available * 100 / total : null;
    return raw === null ? null : Math.max(0, Math.min(100, raw));
  }
  function lowBalanceThresholdNumber(value, min = 0, max = Infinity) {
    if (value === null || value === undefined || typeof value === 'boolean' || String(value).trim() === '') return null;
    const num = Number(value);
    return Number.isFinite(num) && num >= min && num <= max ? num : null;
  }
  function firstLowBalanceThreshold(values, fallback) {
    for (const value of values) {
      const parsed = lowBalanceThresholdNumber(value);
      if (parsed !== null) return parsed;
    }
    return fallback;
  }
  function lowBalanceProviderId(card) {
    return String(card?.provider_id || card?.gateway_binding?.provider_id || card?.id || '').trim();
  }
  function lowBalanceProviderPrefs(card) {
    const pid = lowBalanceProviderId(card);
    return pid ? state?.uiPrefs?.low_balance_thresholds?.providers?.[pid] : null;
  }
  // 渠道卡/实时额度自带阈值 > 渠道偏好 > 币种/占比全局偏好 > 历史默认值。
  function resolveLowBalanceThreshold(card, currency) {
    const prefs = state?.uiPrefs?.low_balance_thresholds;
    const scoped = lowBalanceProviderPrefs(card);
    const cny = /^(?:CNY|RMB)$/i.test(String(currency || '').trim());
    const amount = firstLowBalanceThreshold([
      card?.low_balance_threshold, card?.remote_quota?.low_balance_threshold,
      scoped?.low_balance_threshold, prefs?.[cny ? 'cny' : 'other'],
    ], cny ? 50 : 10);
    const pct = firstLowBalanceThreshold([
      card?.low_balance_pct, card?.remote_quota?.low_balance_pct,
      scoped?.low_balance_pct, prefs?.pct,
    ].map(value => lowBalanceThresholdNumber(value, 0, 100)), 5);
    return {amount, pct};
  }
  function resolveLowCreditThreshold(card = null) {
    const prefs = state?.uiPrefs?.low_balance_thresholds;
    return firstLowBalanceThreshold([
      card?.low_balance_threshold, card?.remote_quota?.low_balance_threshold,
      lowBalanceProviderPrefs(card)?.low_balance_threshold, prefs?.credits,
    ], 50);
  }
  // 金额余额只有真正归零才算用完；低余额按可配置的币种金额与总额占比温和提醒。
  function balanceHealth(remaining, pct, {currency = '', remainingText = '', total = null, card = null} = {}) {
    const amount = parseQuotaNum(remaining);
    const rawRatio = pct === null || pct === undefined || pct === '' ? null : Number(pct);
    const ratio = rawRatio !== null && Number.isFinite(rawRatio) ? rawRatio : null;
    const exhausted = amount !== null ? amount <= 0 : ratio !== null && ratio <= 0;
    const cny = /^(?:CNY|RMB)$/i.test(String(currency || '').trim()) || /[¥￥]/.test(String(remainingText || ''));
    const threshold = resolveLowBalanceThreshold(card, cny ? 'CNY' : currency);
    const lowBalance = !exhausted && amount !== null && amount > 0
      && (amount <= threshold.amount || (parseQuotaNum(total) !== null && parseQuotaNum(total) > 0 && ratio !== null && ratio <= threshold.pct));
    return {exhausted, lowBalance, tone: exhausted ? 'is-err' : lowBalance ? 'is-warn' : 'is-ok'};
  }
  function remoteQuotaUpdatedHtml(rq) {
    const updated = formatQuotaUpdatedAt(rq?.updated_at);
    if (!updated) return '';
    const title = `${appTimezoneInfo().label} ${formatBudgetSinceFull(rq.updated_at)}`;
    return `<div class="remote-quota-updated" title="${escapeHtml(title)}">${escapeHtml(updated)}</div>`;
  }
  function renderProviderRemoteQuota(rq, card = null) {
    // 未接入远端额度时保持原卡片结构完全不变。
    if (!rq) return '';
    if (!rq.ok) return `<div class="remote-quota-box is-error">远端实时额度暂不可用（${escapeHtml(rq.error || '查询失败')}）</div>`;
    const used = escapeHtml(rq.used_text ?? '—');
    const periodKey = String(rq.period_key || '').trim();
    const periodLabel = rq.period_label || ({total:'累计', all:'累计', daily:'每日', day:'每日', weekly:'每周', week:'每周', monthly:'每月', month:'每月', yearly:'每年', year:'每年'}[periodKey.toLowerCase()] || (periodKey ? '周期 ' + periodKey : ''));
    const period = periodLabel ? `<span class="remote-quota-tag">${escapeHtml(periodLabel)}</span>` : '';
    const currency = String(rq.currency || '').trim() ? `<span class="remote-quota-tag mono">${escapeHtml(String(rq.currency).trim().toUpperCase())}</span>` : '';
    if (rq.unlimited) return `<div class="remote-quota-box"><div class="remote-quota-head"><span>远端实时额度</span><span class="remote-quota-tag">不限额</span>${currency}</div><div class="remote-quota-unlimited">渠道已用 <strong class="mono">${used}</strong></div>${remoteQuotaUpdatedHtml(rq)}</div>`;
    const hasText = value => value !== null && value !== undefined && String(value).trim() !== '';
    const finiteNumber = value => hasText(value) && Number.isFinite(Number(value)) ? Number(value) : null;
    const remainingPct = finiteNumber(rq.remaining_pct);
    const usedPct = finiteNumber(rq.used_pct);
    const total = finiteNumber(rq.total);
    const available = finiteNumber(rq.remaining);
    const hasProgress = remainingPct !== null || usedPct !== null || (total !== null && total > 0 && available !== null);
    const remPct = remoteQuotaRemainingPct(rq);
    const health = balanceHealth(rq.remaining, remPct, {currency: rq.currency, remainingText: rq.remaining_text, total: rq.total, card: {...(card || {}), ...rq}});
    const stateClass = health.exhausted ? ' is-err is-exhausted' : health.lowBalance ? ' is-warn' : ' is-ok';
    const stateText = health.exhausted ? '已用完' : health.lowBalance ? '余额偏低' : '';
    // 余额查询没有总额时只展示可用余额；mode=balance 即使误带总额也不画误导性满格条。
    const balanceOnly = String(rq.mode || '').trim().toLowerCase() === 'balance' || rq.balance_only === true
      || (!hasProgress && rq.total == null && (rq.remaining != null || hasText(rq.remaining_text)));
    if (balanceOnly) {
      return `<div class="remote-quota-box is-balance${stateClass}"><div class="remote-quota-head"><span>远端实时余额${period}${currency}</span>${stateText ? `<span class="remote-quota-remaining mono">${stateText}</span>` : ''}</div>
        <div class="remote-quota-unlimited">可用余额 <strong class="mono">${escapeHtml(rq.remaining_text ?? '—')}</strong></div>${remoteQuotaUpdatedHtml(rq)}</div>`;
    }
    // 进度按剩余额度展示：剩余百分比优先，其次用已用百分比反推，最后才用剩余/总额。
    const rawRemaining = remainingPct !== null ? remainingPct
      : usedPct !== null ? 100 - usedPct
      : total !== null && total > 0 && available !== null ? available * 100 / total
      : null;
    // 没有可计算的百分比时降级为仅余额，绝不能默认画 100% 绿条。
    if (rawRemaining === null) {
      return `<div class="remote-quota-box is-balance${stateClass}"><div class="remote-quota-head"><span>远端实时余额${period}${currency}</span>${stateText ? `<span class="remote-quota-remaining mono">${stateText}</span>` : ''}</div>
        <div class="remote-quota-unlimited">可用余额 <strong class="mono">${escapeHtml(rq.remaining_text ?? '—')}</strong></div>${remoteQuotaUpdatedHtml(rq)}</div>`;
    }
    const remaining = Math.max(0, Math.min(100, rawRemaining));
    const exhausted = health.exhausted;
    const display = Number(remaining.toFixed(1));
    const summary = exhausted ? '已用完' : stateText ? `${stateText} · 剩余 ${display}%` : `剩余 ${display}%`;
    return `<div class="remote-quota-box${stateClass}"><div class="remote-quota-head"><span>远端实时额度${period}${currency}</span><span class="remote-quota-remaining mono">${summary}</span></div>
      <div class="remote-quota-grid"><div><span>已用</span><strong class="mono">${used}</strong></div><div><span>总额</span><strong class="mono">${escapeHtml(rq.total_text ?? '—')}</strong></div><div><span>剩余</span><strong class="mono">${escapeHtml(rq.remaining_text ?? '—')}</strong></div></div>
      <div class="quota-bar-track${exhausted ? ' is-exhausted' : ''}" role="progressbar" aria-label="远端实时额度剩余比例" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${display}"${exhausted ? ' aria-valuetext="已耗尽"' : ''}><div class="quota-bar-fill${stateClass}" style="width:${display}%;"></div></div>${remoteQuotaUpdatedHtml(rq)}</div>`;
  }
  // 汇总每个 API 渠道已挂载的引擎；单账号引擎已并入渠道卡，需从原生配额分组中去重。
  function collectMountedEnginesByProvider(quotas, providers) {
    const providerIds = new Set((providers || []).filter(p => p && p.has_key).map(p => p.id));
    const byProvider = new Map();
    const mergedEngines = new Set();
    for (const q of quotas || []) {
      if (!q || !(q.is_gateway_binding === true || q.source === '网关通道')) continue;
      let pid = q.provider_id;
      if (!pid) {
        // 老数据没有 provider_id 时，按当前活跃账号或唯一绑定回查渠道。
        const rows = Object.entries(state.gatewayBindings?.[q.engine] || {});
        const hit = rows.find(([accountId]) => accountId === q.active_account_id) || (rows.length === 1 ? rows[0] : null);
        pid = hit?.[1]?.provider_id;
      }
      if (!pid || !providerIds.has(pid)) continue;
      const list = byProvider.get(pid) || [];
      const accountRows = (Array.isArray(q.accounts_quotas) ? q.accounts_quotas : []).filter(Boolean);
      const accounts = accountRows.map(acct => ({
        accountId: workbenchAccountId(acct),
        name: workbenchAccountDisplayName(q.engine, acct),
      }));
      if (!accounts.length) {
        const activeId = String(q.active_account_id || q.account_id || '').trim();
        const label = String(q.active_account_label || q.account_label || q.account || q.account_name || '').trim();
        if (activeId || label) accounts.push({accountId: activeId, name: label || activeId});
      }
      const accountCount = accounts.length;
      list.push({engine: q.engine, name: cleanEngineTitle(q.engine), accountCount, accounts});
      byProvider.set(pid, list);
      // 仅单账号挂载会被渠道卡完全聚合；多账号仍保留原生分组明细。
      if (!(accountCount > 1)) mergedEngines.add(q.engine);
    }
    return {byProvider, mergedEngines};
  }

  function renderProviderBudgetMeters(b, card = null) {
    return ['daily','total'].map(scope=>{
      const limit=b[`${scope}_limit_usd`];
      if(!positive(limit))return '';
      const remaining=b[`${scope}_remaining_usd`], label=scope==='daily'?'每日限额':'累计限额';
      const left=remaining===0 || (b.exhausted && b.reason===scope) ? 0 : Math.max(0,100-positive(b[`${scope}_used_pct`]));
      const display=left>0 && left<0.1 ? '&lt;0.1' : Number(left.toFixed(1));
      const since = scope === 'total' && Number.isFinite(Number(b.total_limit_since)) && Number(b.total_limit_since) > 0 ? Number(b.total_limit_since) : null;
      const title = since === null ? `<span>${label} ${usageMoney(limit, budgetLimit)}</span>` : `<span class="budget-meter-title">${label} ${usageMoney(limit, budgetLimit)}<span class="budget-since-tag" title="累计限额起算时间（${escapeHtml(appTimezoneInfo().label)}）：${escapeHtml(formatBudgetSinceFull(since))}">自 ${escapeHtml(formatBudgetSinceShort(since))} 起</span></span>`;
      const summary = since === null ? `<span class="mono">剩余 ${usageMoney(remaining)} · ${display}%</span>` : `<span class="mono">已用 ${usageMoney(b.total_budget_cost_usd ?? b.total_cost_usd)} · 剩余 ${usageMoney(remaining)} · ${display}%</span>`;
      const meterTone = balanceHealth(remaining, left, {total: limit, card}).tone;
      const meterHealth = balanceHealth(remaining, left, {total: limit, card});
      return `<div class="budget-meter"><div class="budget-meter-caption">${title}${summary}</div>
        <div class="quota-bar-track${meterHealth.exhausted?' is-exhausted':''}" role="progressbar" aria-label="${label}剩余比例" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${left}"${meterHealth.exhausted?' aria-valuetext="已用完"':''}><div class="quota-bar-fill ${meterTone}" style="width:${left}%;"></div></div></div>`;
    }).join('');
  }
  function renderProviderBudgetCard(p, mountedEngines = [], opts = {}) {
    const b=p.budget || p, pid=escapeHtml(p.id), editing=p.id===state.budgetEditingId;
    const eff = providerEffectiveRemoteQuota(p);
    const live = usageProviderSnapshot(p.id) || (p.remote_quota && typeof p.remote_quota === 'object' && Object.hasOwn(p.remote_quota, 'ok') ? p.remote_quota : null);
    const checking = Boolean(state.providerQuotaChecking?.[p.id]);
    const bars = renderProviderBudgetMeters(b, p);
    // 用量已产生但金额为 0 时展示 Tokens，避免误报 $0.00。
    const foldStats = [];
    const stats = [['今日消耗','today'],['累计消耗','total']].map(([label,key])=>{
      const tokens = positive(b[`${key}_tokens`]);
      const noPrice = live?.ok === true && !(positive(b[`${key}_cost_usd`]) > 0) && tokens > 0;
      const main = noPrice ? `${fmtTokens(tokens)} Tokens` : usageMoney(b[`${key}_cost_usd`]);
      const sub = noPrice ? '未设置模型单价' : (p.budget ? fmtTokens(b[`${key}_tokens`]) + ' Tokens' : '待刷新');
      foldStats.push(`<span>${key === 'today' ? '今' : '累'} ${main}</span>`);
      return `<div><span>${label}</span><strong class="mono">${main}</strong><small class="mono">${sub}</small></div>`;
    }).join('');
    const mountPills = (mountedEngines || []).flatMap(m => {
      const bindings = Array.isArray(m.accounts) && m.accounts.length ? m.accounts : [{accountId: '', name: ''}];
      return bindings.map(account => {
        const label = `已绑定至 ${m.name}${account.name ? ` · ${account.name}` : ''}`;
        const attrs = account.accountId ? ` data-usage-select="account:${escapeHtml(m.engine)}:${escapeHtml(account.accountId)}"` : '';
        return `<button type="button" class="channel-mount-pill"${attrs}>${escapeHtml(label)}</button>`;
      });
    }).join('');
    const mountNames = (mountedEngines || []).flatMap(m => {
      const accounts = Array.isArray(m.accounts) && m.accounts.length ? m.accounts : [{name: ''}];
      return accounts.map(account => `${m.name}${account.name ? ` · ${account.name}` : ''}`);
    });
    const mountSummary = mountNames.length
      ? `已绑定至 ${mountNames.slice(0, 2).join('、')}${mountNames.length > 2 ? ` 等 ${mountNames.length} 项` : ''}`
      : '未绑定';
    const manageEngines = [...new Set((mountedEngines || []).map(m => m.engine).filter(Boolean))];
    const manageBtns = state.engineAccounts
      ? manageEngines.map(engine => `<button type="button" class="soft-btn is-sm" data-manage-accounts="${escapeHtml(engine)}">${escapeHtml(cleanEngineTitle(engine))} 账号</button>`).join('')
      : '';
    const foldHtml = `<details class="budget-local-details"><summary style="width:100%;justify-content:space-between;gap:8px;"><span>本地消耗与挂载明细</span><span class="budget-fold-summary" style="min-width:0;text-align:right;">${foldStats.join(' · ')} · ${mountSummary}</span></summary>
      ${mountPills ? `<div class="quota-detail-tags">${mountPills}</div>` : ''}
      <div class="budget-stats">${stats}</div>
      ${manageBtns ? `<div class="budget-detail-actions">${manageBtns}</div>` : ''}
    </details>`;
    let toggle = '未设预算 · 设置';
    if (positive(b.daily_limit_usd)) toggle = `日 ${usageMoney(b.daily_limit_usd, budgetLimit)} · 调整`;
    else if (positive(b.total_limit_usd)) toggle = `总 ${usageMoney(b.total_limit_usd, budgetLimit)} · 调整`;
    if (b.exhausted) toggle = '已达限额 · 调整';
    const checkBtn = (label) => `<button type="button" class="soft-btn is-sm is-ghost budget-card-action-btn budget-card-quota-action${checking ? ' is-querying' : ''}" style="min-width:5.75em;white-space:nowrap;" data-budget-action="check-quota" data-check-provider-quota="${pid}" ${checking ? 'disabled aria-busy="true"' : ''}>${checking ? '查询中…' : label}</button>`;
    // 尚未拉到远端实时余额时，左栏空态框内已提供「立即查余额 / 配置余额查询」按钮，头部不再重复放同功能按钮。
    const quotaBtn = live && opts.showQuotaAction !== false ? checkBtn('↻ 查余额') : '';
    const remotePanel = live
      ? renderProviderRemoteQuota(live, p)
      : eff.enabled
        ? `<div class="budget-remote-empty is-lite"><span>余额监控：${escapeHtml(eff.label || eff.preset)}${eff.auto ? '（自动识别）' : ''}</span>${opts.showQuotaAction === false ? '' : checkBtn('立即查余额')}</div>`
        : `<div class="budget-remote-empty is-lite"><span>尚未启用远端余额监控</span><button type="button" class="soft-btn is-sm is-ghost" data-edit-custom-quota="${pid}">配置余额查询</button></div>`;
    return `<article class="quota-card budget-card${editing?' is-editing':''}" data-budget-card="${pid}"><div class="quota-head budget-card-head"><div class="quota-brand"><span class="provider-dot">${iconForEngine(p.id)}</span><strong>${escapeHtml(p.name)}</strong></div>
      <div class="budget-card-actions">${quotaBtn}<button type="button" class="budget-toggle budget-card-action-btn budget-card-budget-action${b.exhausted?' budget-stop':''}" data-budget-action="edit-budget" data-budget-toggle="${pid}" aria-expanded="${editing}">${editing?'收起':toggle}</button></div></div>
      <div class="budget-card-body"><div class="budget-remote-panel">${remotePanel}</div></div>${bars}${foldHtml}</article>`;
  }
  function renderProviderBudgets(providers, saved = '', mountedByProvider = null) {
    const list=(providers || []).filter(p=>p.has_key);
    if(!list.length)return '';
    // 局部刷新（保存限额或点「调整」）未传挂载表时，从最新配额缓存重建，避免挂载标签丢失。
    const mounted = mountedByProvider || collectMountedEnginesByProvider(state.usageCache?.quotas || [], providers).byProvider;
    const editing = list.find(p => p.id === state.budgetEditingId);
    const panel = editing ? `<form class="budget-panel" data-budget-save="${escapeHtml(editing.id)}">
      <div class="budget-panel-head"><strong>设置限额 · ${escapeHtml(editing.name)}</strong><button type="button" class="soft-btn is-sm" data-budget-close aria-label="关闭限额编辑">×</button></div>
      ${renderBudgetInputs(editing.budget || editing)}
      <div class="budget-actions"><button type="submit" class="soft-btn budget-primary">保存限额</button><button type="button" class="soft-btn" data-budget-close>取消</button><span role="status" class="quota-note">${escapeHtml(saved)}</span></div></form>` : '';
    return `<section class="budget-section usage-group" aria-label="API 渠道余额与预算"><div class="usage-sec-head"><h4>API 渠道余额与预算</h4><div class="quota-actions"><button type="button" class="soft-btn is-sm" data-gw-action="settings">管理渠道</button></div></div><div class="budget-cards">${list.map(p => renderProviderBudgetCard(p, mounted.get(p.id) || [])).join('')}</div>${panel}</section>`;
  }
  function editProviderBudget(id) {
    const body = usageBody();
    if (!body) return false;
    const providers = state.usageCache?.custom_providers || state.customProviders;
    if (id && !providers.some(p => p.id === id && p.has_key)) return false;
    const previous = state.budgetEditingId;
    state.budgetEditingId = id;
    if (id) state.lowBalanceEditingId = '';
    // 新工作台详情区为局部渲染，只刷新右侧与抽屉，不整窗重排。
    if (body.querySelector?.('[data-usage-workbench]')) {
      redrawUsageDetailOnly();
      const target = id ? body.querySelector('.budget-amount') :
        [...(body.querySelectorAll?.('[data-budget-toggle]') || [])].find(button => button.dataset?.budgetToggle === previous);
      target?.focus?.({preventScroll:true});
      return true;
    }
    const section = body.querySelector('.budget-section');
    if (!section) return false;
    const detailsState = captureUsageDetailsState(section);
    section.outerHTML = renderProviderBudgets(providers);
    restoreUsageDetailsState(body.querySelector('.budget-section'), detailsState);
    const target = id ? body.querySelector('.budget-amount') :
      [...body.querySelectorAll('[data-budget-toggle]')].find(button => button.dataset.budgetToggle === previous);
    target?.focus({preventScroll:true});
    scrollUsageChildIntoContainer(target?.closest?.('.budget-panel, .budget-card'));
    return true;
  }
  async function openUsageBudget(id) {
    // 从渠道入口进入时直接定位到对应渠道详情；其余入口沿用新工作台默认总览。
    state.usageSelection = id ? {kind: 'provider', id} : {kind: 'overview'};
    state.usageTab = id ? 'quotas' : 'analytics';
    const loaded = openUsageSheet(false, id ? 'quotas' : 'analytics');
    if (!id) return;
    // openUsageSheet 会把选择重置为总览；打开后重新定位渠道并同步左侧选中态。
    const focusProvider = () => {
      if (!usageVisible()) return false;
      state.usageSelection = {kind: 'provider', id};
      state.usageAcctDay = '';
      state.usageAcctScope = 'range';
      if (usageBody()?.querySelector?.('[data-usage-workbench]')) redrawUsageSelectionDom({resetScroll: true});
      return editProviderBudget(id);
    };
    if (!focusProvider()) {
      await loaded;
      focusProvider();
    }
  }
  async function saveProviderBudgetForm(form) {
    const id=form.dataset.budgetSave, button=form.querySelector('button[type=submit]'), status=form.querySelector('[role=status]');
    if(button.disabled)return;
    button.disabled=true; status.textContent='正在保存…';
    try {
      const response=await apiFetch(`/api/custom-providers/${encodeURIComponent(id)}/budget`, {method:'POST',body:JSON.stringify(readBudgetInputs(form))});
      // 本地限额保存响应可能省略远端额度，按渠道编号保留已有快照，避免重绘时闪烁消失。
      const previousRemoteQuota = new Map((state.usageCache?.custom_providers || []).filter(p=>p.remote_quota != null).map(p=>[p.id,p.remote_quota]));
      const providers=(response.custom_providers || []).map(p=>!Object.hasOwn(p,'remote_quota') && previousRemoteQuota.has(p.id) ? {...p,remote_quota:previousRemoteQuota.get(p.id)} : p);
      ++providerBudgetRevision;
      state.customProviders=providers;
      if(state.usageCache){state.usageCache={...state.usageCache,custom_providers:providers};persistUsageSnapshot();}
      const section=form.closest('.budget-section');
      if (usageBody()?.querySelector?.('[data-usage-workbench]')) {
        redrawUsageDetailOnly();
        usageBody()?.querySelector?.('.usage-bound-provider-card .budget-toggle, .usage-provider-detail .budget-toggle')?.focus?.({preventScroll:true});
      } else if (section?.isConnected) {
        const focused = form.contains(document.activeElement);
        const detailsState = captureUsageDetailsState(section);
        section.outerHTML=renderProviderBudgets(providers, '限额已保存');
        restoreUsageDetailsState(usageBody()?.querySelector('.budget-section'), detailsState);
        if (focused) usageBody()?.querySelector('.budget-panel button[type=submit]')?.focus({preventScroll:true});
      } else {
        redrawUsageView();
      }
      refreshOverview();
    } catch(err) {status.textContent=err.message || '保存失败';}
    finally {button.disabled=false;}
  }
  let providerBudgetRevision=0;

  // 读取渠道实时余额快照：优先事件流写入的 providerQuotaLive，其次用量缓存里带 ok 标记的实时结果。
  function usageProviderSnapshot(pid) {
    const live = state.providerQuotaLive?.[pid];
    if (live) return live;
    const list = Array.isArray(state.usageCache?.custom_providers) ? state.usageCache.custom_providers : [];
    const hit = list.find(item => item && item.id === pid && item.remote_quota &&
      typeof item.remote_quota === 'object' && Object.hasOwn(item.remote_quota, 'ok'));
    return hit ? hit.remote_quota : null;
  }

  // 计算渠道实际生效的余额监控配置：显式配置优先，其次把 Air Outer 地址识别为自动监控。
  function providerEffectiveRemoteQuota(p) {
    if (p?.remote_quota_effective) return p.remote_quota_effective;
    const cfg = typeof savedRemoteQuotaConfig === 'function'
      ? savedRemoteQuotaConfig(p)
      : remoteQuotaConfigOf(p?.remote_quota_config ?? p?.remote_quota);
    if (cfg?.enabled === false) return {enabled: false, auto: false, preset: '', label: ''};
    if (cfg?.enabled === true) {
      const presetId = cfg.preset || 'custom';
      const label = remoteQuotaPresetOptions().find(x => x.id === cfg.preset)?.name || cfg.preset || '自定义';
      return {enabled: true, auto: false, preset: presetId, label};
    }
    if (/co\.air-outer\.com/i.test(String(p?.base_url || ''))) {
      return {enabled: true, auto: true, preset: 'air_outer', label: 'Air Outer'};
    }
    return {enabled: false, auto: false, preset: '', label: ''};
  }

  // 设置页渠道卡片内的紧凑额度条：区分查询中、失败、不限额、仅余额和额度区间。
  function renderChannelCompactQuota(p, live, eff, checking) {
    if (checking === true) return '<div class="channel-card-quota">正在查询实时余额…</div>';
    if (live) {
      if (!live.ok) {
        return `<div class="channel-card-quota is-err">余额查询失败：${escapeHtml(live.error || '请检查配置')}</div>`;
      }
      if (live.unlimited) {
        return `<div class="channel-card-quota is-ok">远端额度：不限额 · 已用 <strong class="mono">${escapeHtml(live.used_text ?? '—')}</strong></div>`;
      }
      const pctValue = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
      const availablePct = pctValue(live.remaining_pct);
      const usedPct = pctValue(live.used_pct);
      const total = pctValue(live.total), available = pctValue(live.remaining);
      const hasProgress = availablePct !== null || usedPct !== null || (total !== null && total > 0 && available !== null);
      if (live.balance_only || String(live.mode || '').trim().toLowerCase() === 'balance'
        || (!hasProgress && live.total == null && (live.remaining != null || String(live.remaining_text ?? '').trim()))) {
        return `<div class="channel-card-quota is-ok">实时余额 <strong class="mono">${escapeHtml(live.remaining_text ?? '—')}</strong></div>`;
      }
      const remPct = availablePct !== null ? Math.max(0, Math.min(100, availablePct))
        : usedPct !== null ? Math.max(0, Math.min(100, 100 - usedPct))
        : total !== null && total > 0 && available !== null ? Math.max(0, Math.min(100, available * 100 / total))
        : null;
      if (remPct === null) return `<div class="channel-card-quota is-ok">实时余额 <strong class="mono">${escapeHtml(live.remaining_text ?? '—')}</strong></div>`;
      const tone = ` ${quotaRemainingTone(remPct, { longCycle: remoteQuotaIsLongCycle(live) })}`;
      return `<div class="channel-card-quota${tone}">实时额度 余 <strong class="mono">${escapeHtml(live.remaining_text ?? '—')}</strong> / <span class="mono">${escapeHtml(live.total_text ?? '—')}</span>（已用 ${escapeHtml(live.used_text ?? '—')} · 余 ${Number(remPct.toFixed(1))}%）</div>`;
    }
    if (eff?.enabled) {
      return `<div class="channel-card-quota">余额监控：${escapeHtml(eff.label || eff.preset)}${eff.auto ? '（自动识别）' : ''} · 点击「↻ 查余额」获取实时金额</div>`;
    }
    return '';
  }

  function renderSavedGatewayProviders() {
    const list = state.customProviders;
    return list.length
      ? list.map((p) => {
          const pid = escapeHtml(p.id);
          const protoTag = gatewayProtocols.find(([id])=>id===normalizeGatewayProtocol(p.protocol))?.[1] || 'OpenAI /v1';
          const official = p.id===officialId;
          const mCount = (p.models || []).length;
          const source = {magpie: 'Magpie', sub2api: 'Sub2API'}[p.source];
          const eff = providerEffectiveRemoteQuota(p);
          const live = usageProviderSnapshot(p.id);
          const checking = Boolean(state.providerQuotaChecking?.[p.id]);
          return `
            <div class="quota-card channel-card" style="gap:8px;">
              <div class="quota-head channel-card-head">
                <div class="quota-brand">
                  <span class="provider-dot">${ICONS.custom}</span>
                  <span>${escapeHtml(p.name)}</span>
                  ${source ? `<span class="gw-chip">${source}</span>` : ''}
                  <span class="plan-pill mono">${escapeHtml(protoTag)}</span>
                  <span class="subtle-tag is-ok mono">${mCount} 模型</span>
                  ${eff.enabled ? `<span class="subtle-tag mono">${eff.auto ? '自动余额监控' : '余额监控'}</span>` : ''}
                  ${budgetBadges(p)}
                </div>
                <div class="quota-actions">
                  <button type="button" class="soft-btn is-sm is-accent" data-gw-action="bind" data-provider="${pid}">挂给 CLI</button>
                  ${eff.enabled
                    ? `<button type="button" class="soft-btn is-sm" data-check-provider-quota="${pid}" ${checking ? 'disabled aria-busy="true"' : ''}>${checking ? '查询中…' : '↻ 查余额'}</button>`
                    : `<button type="button" class="soft-btn is-sm" data-edit-custom-quota="${pid}">配置余额</button>`}
                  ${official ? '<button type="button" class="soft-btn is-sm" data-fetch-official="1">↻ 拉取模型</button>' : source ? `<button type="button" class="soft-btn is-sm" data-gw-action="sync" data-provider="${pid}">↻ 同步</button>` : `<button type="button" class="soft-btn is-sm" data-fetch-saved="${pid}">↻ 拉取模型</button>`}
                  <button type="button" class="soft-btn is-sm" data-edit-custom="${pid}">${official?'配置与同步':'编辑'}</button>
                  <button type="button" class="soft-btn is-sm is-danger" data-del-custom="${pid}">${official?'移除官方 Key':'删除'}</button>
                </div>
              </div>
              ${renderChannelCompactQuota(p, live, eff, checking)}
              <div class="quota-note mono channel-card-meta">${escapeHtml(p.base_url)}  |  Key: ${escapeHtml(p.masked_key || '已保存')}${p.default_model ? '  |  默认: ' + escapeHtml(p.default_model) : ''}</div>
              ${renderGatewayBindings(p)}
            </div>
          `;
        }).join('')
      : `<div class="quota-note" style="padding:6px 4px;">尚未添加渠道。可在上方选择预设或填写任意兼容 API 地址。</div>`;

  }

  // 渠道表单是否展开：新建、草稿编辑或挂载中均需保持可见。
  function customProviderFormVisible() {
    return Boolean(state.customFormOpen || !state.customProviders.length || state.customDraft?.id || state.customDraft?.mount_pending);
  }
  // 渠道面板顶部摘要条：供设置页刷新时单独替换，避免整块重绘。
  function renderChannelPaneBar() {
    const count = (state.customProviders || []).length;
    const showForm = customProviderFormVisible();
    return `<div id="channelPaneBar" class="channel-pane-bar"><span class="channel-pane-summary">${count ? `已配置 ${count} 个 API 渠道` : '尚未配置 API 渠道'}</span>${showForm && count ? '' : '<button type="button" class="soft-btn is-sm is-accent" id="openNewChannelFormBtn">+ 新增 API 渠道</button>'}</div>`;
  }
  // 渠道表单插槽：设置页可只刷新这一块，保留上方已保存渠道列表。
  function renderCustomProviderSlot() {
    return customProviderFormVisible() ? renderCustomProviderForm() : '';
  }

  function renderCustomProvidersPane() {
    const showGateways = showLocalGatewaysEnabled();
    return `<p class="quota-note">${showGateways
      ? '保存的 Key 与本机网关须挂载到 Codex、Claude Code、Factory Droid 或 Pi 后使用。'
      : '保存的 API Key 须挂载到 Codex、Claude Code、Factory Droid 或 Pi 后使用。'}</p>
      ${renderChannelPaneBar()}
      ${showGateways ? `<section id="gatewayDiscoverCard" class="quota-card gw-card">${renderGatewayDiscover()}</section>` : ''}
      <div id="gatewaySavedCards" class="gw-saved">${renderSavedGatewayProviders()}</div>
      <div id="customProviderSlot">${renderCustomProviderSlot()}</div>`;
  }

  // 远端额度预设：后端未下发清单时使用内置 6 项兜底，保证表单始终可用。
  const remoteQuotaBuiltinPresets = [
    {id: 'air_outer', name: 'Air Outer', default_method: 'GET', default_auth_type: 'bearer'},
    {id: 'openai_billing', name: 'One-API / OpenAI Billing', default_method: 'GET', default_auth_type: 'bearer'},
    {id: 'openrouter', name: 'OpenRouter', default_method: 'GET', default_auth_type: 'bearer'},
    {id: 'deepseek', name: 'DeepSeek', default_method: 'GET', default_auth_type: 'bearer'},
    {id: 'moonshot', name: 'Moonshot / Kimi', default_method: 'GET', default_auth_type: 'bearer'},
    {id: 'custom', name: '自定义 JSON 字段映射', default_method: 'GET', default_auth_type: 'bearer'}
  ];
  function remoteQuotaPresetOptions() {
    const raw = state.remoteQuotaPresets;
    const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : [];
    const valid = list.filter(item => item && item.id);
    return valid.length ? valid : remoteQuotaBuiltinPresets;
  }
  function providerPresetOptions() {
    const raw = state.providerPresets;
    const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : [];
    const valid = list.filter(item => item && item.id);
    // 官方预设始终保留在首位：后端未下发时自动补齐，确保 OpenAI 官方接口可选。
    if (!valid.some(item => item.id === 'openai_official')) {
      valid.unshift({id: 'openai_official', name: 'OpenAI 官方', protocol: 'openai-responses', base_url: openAIBase,
        default_exit: 'vmrack_us', remote_quota_preset: 'openai_billing', hint: 'OpenAI 官方 API Key'});
    }
    return valid;
  }
  // 远端额度配置与运行结果都放在 remote_quota 字段，仅后者带 ok 标记，可用于区分。
  function remoteQuotaConfigOf(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (Object.hasOwn(value, 'ok')) return null; // 实时快照绝不当作配置
    return Object.hasOwn(value, 'enabled') || Object.hasOwn(value, 'preset') ? value : null;
  }
  function availableExitOptions() {
    // 出口按钮跟随后端下发的线路清单，排除智能分流后保留各线路短名。
    const exits = Array.isArray(state.exits) ? state.exits.filter(ex => ex && ex.id && ex.id !== 'auto') : [];
    if (exits.length) return exits.map(ex => ({id: ex.id, label: ex.short_name || ex.name || ex.id}));
    return [
      { id: 'oracle_sg', label: '新加坡直出' },
      { id: 'home_att', label: 'AT&T 家宽' },
      { id: 'vmrack_us', label: 'VMRACK L2' },
      { id: 'vmrack_l3', label: 'VMRACK L3' },
      { id: 'jiaren_us', label: '家人云出口' }
    ];
  }
  function renderProviderPresetBar(draft) {
    const presets = providerPresetOptions();
    if (!presets.length) return '';
    const active = String(draft?.preset_id || (draft?.id === officialId ? 'openai_official' : ''));
    return `<div class="provider-preset-bar"><span class="field-label">供应商预设</span><div class="effort-pills">${presets.map(item =>
      `<button type="button" class="mini-seg${active === item.id ? ' is-active' : ''}" data-provider-preset="${escapeHtml(item.id)}" title="${escapeHtml(item.hint || '')}">${escapeHtml(item.name || item.label || item.id)}</button>`
    ).join('')}</div></div>`;
  }
  function remoteQuotaFieldValue(form, id, name, trim = true) {
    const field = form?.querySelector?.(`#${id}`) || form?.elements?.[name] ||
      (typeof document !== 'undefined' ? document.getElementById(id) : null);
    if (!field || !('value' in field)) return '';
    const value = String(field.value ?? '');
    return trim ? value.trim() : value;
  }
  // 把表单里的远端额度输入同步回草稿；表单未包含该区块时保持原配置不动。
  function syncDraftRemoteQuotaInputs(form) {
    if (!state.customDraft) return null;
    const hasControls = Boolean(form?.elements?.['rq_preset']) || Boolean(form?.querySelector?.('#cpRqPresetSel')) ||
      (typeof document !== 'undefined' && Boolean(document.getElementById('cpRqPresetSel')));
    if (!hasControls) return remoteQuotaConfigOf(state.customDraft.remote_quota);
    const config = readDraftRemoteQuota(form);
    state.customDraft.remote_quota = config;
    return config;
  }
  // 生成可直接提交给 /api/custom-providers 或 /test-remote-quota 的远端额度对象。
  function readDraftRemoteQuota(form) {
    const preset = remoteQuotaFieldValue(form, 'cpRqPresetSel', 'rq_preset');
    if (!preset) return null;
    if (preset === 'disabled') return {enabled: false};
    const method = (remoteQuotaFieldValue(form, 'cpRqMethodSel', 'rq_method') || 'GET').toUpperCase();
    const authType = (remoteQuotaFieldValue(form, 'cpRqAuthTypeSel', 'rq_auth_type') || 'bearer').toLowerCase();
    const scaleValue = Number(remoteQuotaFieldValue(form, 'cpRqScaleInp', 'rq_scale'));
    const config = {
      enabled: true,
      preset,
      url: remoteQuotaFieldValue(form, 'cpRqUrlInp', 'rq_url'),
      method: method === 'POST' ? 'POST' : 'GET',
      auth_type: ['bearer', 'x-api-key', 'header'].includes(authType) ? authType : 'bearer',
      auth_prefix: remoteQuotaFieldValue(form, 'cpRqAuthPrefixInp', 'rq_auth_prefix', false),
      currency: remoteQuotaFieldValue(form, 'cpRqCurrencyInp', 'rq_currency').toUpperCase(),
      scale: Number.isFinite(scaleValue) && scaleValue > 0 ? scaleValue : 1
    };
    if (config.auth_type === 'header') {
      const header = remoteQuotaFieldValue(form, 'cpRqAuthHeaderInp', 'rq_auth_header');
      if (header) config.auth_header = header;
    }
    if (preset === 'custom') {
      const mapping = {};
      for (const [id, name, key] of [['cpRqTotalPathInp', 'rq_total_path', 'total_path'],
        ['cpRqUsedPathInp', 'rq_used_path', 'used_path'], ['cpRqRemainingPathInp', 'rq_remaining_path', 'remaining_path'],
        ['cpRqUnlimitedPathInp', 'rq_unlimited_path', 'unlimited_path'], ['cpRqCurrencyPathInp', 'rq_currency_path', 'currency_path'],
        ['cpRqPeriodPathInp', 'rq_period_path', 'period_path']]) {
        const path = remoteQuotaFieldValue(form, id, name);
        if (path) mapping[key] = path;
      }
      mapping.scale = config.scale;
      config.mapping = mapping;
    }
    return config;
  }
  function renderRemoteQuotaFields(preset, config, meta, test) {
    const method = String(config?.method || meta?.default_method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    const rawAuth = String(config?.auth_type || meta?.default_auth_type || 'bearer').toLowerCase();
    const authType = ['bearer', 'x-api-key', 'header'].includes(rawAuth) ? rawAuth : 'bearer';
    const scale = config?.scale ?? config?.mapping?.scale ?? 1;
    const prefix = config?.auth_prefix ?? (authType === 'bearer' ? 'Bearer ' : '');
    const mapping = config?.mapping || {};
    const urlHint = preset === 'custom' ? '输入余额查询地址' :
      `留空使用预设默认地址${meta?.default_path ? '（' + meta.default_path + '）' : ''}`;
    const mappingInput = (id, name, label, key, placeholder) => `<label>
      <span class="field-label">${label}</span>
      <input id="${id}" name="${name}" class="clean-input mono" placeholder="${placeholder}" value="${escapeHtml(mapping[key] || '')}">
    </label>`;
    const testPreview = test ? renderProviderRemoteQuota(test) : '<span class="quota-note">尚未测试。</span>';
    return `<div class="remote-quota-fields">
      <label><span class="field-label">查询 URL${preset === 'custom' ? '（必填）' : '（可选）'}</span>
        <input id="cpRqUrlInp" name="rq_url" class="clean-input mono" placeholder="${escapeHtml(urlHint)}" value="${escapeHtml(config?.url || '')}"${preset === 'custom' ? ' required' : ''}></label>
      <div class="form-grid-2">
        <label><span class="field-label">请求方法</span>
          <select id="cpRqMethodSel" name="rq_method" class="clean-input">
            <option value="GET"${method === 'GET' ? ' selected' : ''}>GET</option>
            <option value="POST"${method === 'POST' ? ' selected' : ''}>POST</option>
          </select></label>
        <label><span class="field-label">鉴权方式</span>
          <select id="cpRqAuthTypeSel" name="rq_auth_type" class="clean-input">
            <option value="bearer"${authType === 'bearer' ? ' selected' : ''}>Bearer</option>
            <option value="x-api-key"${authType === 'x-api-key' ? ' selected' : ''}>x-api-key</option>
            <option value="header"${authType === 'header' ? ' selected' : ''}>自定义请求头</option>
          </select></label>
        <label${authType === 'header' ? '' : ' hidden'}><span class="field-label">自定义头名</span>
          <input id="cpRqAuthHeaderInp" name="rq_auth_header" class="clean-input mono" placeholder="输入请求头名称" value="${escapeHtml(config?.auth_header || '')}"></label>
        <label><span class="field-label">鉴权前缀</span>
          <input id="cpRqAuthPrefixInp" name="rq_auth_prefix" class="clean-input mono" placeholder="输入认证前缀（可选）" value="${escapeHtml(prefix)}"></label>
        <label><span class="field-label">币种</span>
          <input id="cpRqCurrencyInp" name="rq_currency" class="clean-input mono" placeholder="输入货币代码" value="${escapeHtml(config?.currency || '')}"></label>
        <label><span class="field-label">数值倍率</span>
          <input id="cpRqScaleInp" name="rq_scale" class="clean-input mono" type="number" inputmode="decimal" min="0" step="any" placeholder="1" value="${escapeHtml(String(scale))}"></label>
      </div>
      ${preset === 'custom' ? `<div class="form-grid-2 remote-quota-mapping">
        ${mappingInput('cpRqTotalPathInp', 'rq_total_path', '总额字段路径', 'total_path', '输入总额字段路径')}
        ${mappingInput('cpRqUsedPathInp', 'rq_used_path', '已用字段路径', 'used_path', '输入已用字段路径')}
        ${mappingInput('cpRqRemainingPathInp', 'rq_remaining_path', '剩余字段路径', 'remaining_path', '输入剩余字段路径')}
        ${mappingInput('cpRqUnlimitedPathInp', 'rq_unlimited_path', '不限额字段路径', 'unlimited_path', '输入不限额字段路径')}
        ${mappingInput('cpRqCurrencyPathInp', 'rq_currency_path', '币种字段路径', 'currency_path', '输入币种字段路径')}
        ${mappingInput('cpRqPeriodPathInp', 'rq_period_path', '周期字段路径', 'period_path', '输入周期字段路径')}
      </div>` : ''}
      <div class="quota-actions"><button type="button" class="soft-btn is-sm" id="testRemoteQuotaBtn">测试余额查询</button><span class="quota-note">仅做只读查询，不会保存配置</span></div>
      <div id="cpRqTestResult" role="status">${testPreview}</div>
    </div>`;
  }
  function remoteQuotaDetailsDefaultOpen(enabled) {
    return typeof state.remoteQuotaDetailsOpen === 'boolean' ? state.remoteQuotaDetailsOpen : enabled;
  }
  function renderRemoteQuotaConfig(draft, savedProvider) {
    const draftHasQuota = Boolean(draft) && Object.hasOwn(draft, 'remote_quota');
    // 已存配置既可能来自独立字段，也可能由统一读取函数计算，未显式配置时返回 null。
    const savedConfig = typeof savedRemoteQuotaConfig === 'function'
      ? savedRemoteQuotaConfig(savedProvider)
      : remoteQuotaConfigOf(savedProvider?.remote_quota_config ?? savedProvider?.remote_quota);
    const config = remoteQuotaConfigOf(draftHasQuota ? draft.remote_quota : savedConfig);
    const presets = remoteQuotaPresetOptions();
    const selected = config?.enabled === false ? 'disabled' : config?.enabled === true ? (config.preset || 'custom') : '';
    const meta = presets.find(item => item.id === selected);
    const enabled = config?.enabled === true;
    const autoEff = !config && savedProvider?.remote_quota_effective?.auto === true ? savedProvider.remote_quota_effective : null;
    const statusText = enabled ? `已启用 · ${meta?.name || meta?.label || selected}`
      : selected === 'disabled' ? '已显式禁用'
      : autoEff ? `自动识别 · ${autoEff.label || autoEff.preset}`
      : '未启用（自动识别）';
    const statusOk = enabled || Boolean(autoEff);
    const options = [
      `<option value=""${selected === '' ? ' selected' : ''}>自动识别 / 不启用</option>`,
      `<option value="disabled"${selected === 'disabled' ? ' selected' : ''}>显式禁用</option>`,
      ...presets.map(item => `<option value="${escapeHtml(item.id)}"${selected === item.id ? ' selected' : ''}>${escapeHtml(item.name || item.label || item.id)}</option>`)
    ].join('');
    const fields = selected && selected !== 'disabled' ? renderRemoteQuotaFields(selected, config, meta, draft?.remote_quota_test) : '';
    return `<div class="remote-quota-section"><details class="remote-quota-config" id="remoteQuotaDetails"${remoteQuotaDetailsDefaultOpen(enabled) ? ' open' : ''}>
      <summary><span>远端余额 / 额度查询（可选）</span><span class="subtle-tag${statusOk ? ' is-ok' : ''}">${escapeHtml(statusText)}</span></summary>
      <div class="remote-quota-config-body">
        <label><span class="field-label">额度预设</span>
          <select id="cpRqPresetSel" name="rq_preset" class="clean-input">${options}</select></label>
        ${fields}
      </div>
    </details></div>`;
  }

  // 表单局部重建时记住手动展开态；原生 toggle 在捕获阶段监听，不依赖其他模块配合。
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('toggle', event => {
      const details = event?.target;
      // 仅记录仍挂载在文档中的用户手动展开态，避免局部重绘移除旧节点时把默认展开误记为关闭。
      if (details?.matches?.('#remoteQuotaDetails') && details.isConnected !== false) state.remoteQuotaDetailsOpen = Boolean(details.open);
    }, true);
  }

  function renderCustomProviderForm() {
    const official = state.customProviders.find(p => p.id === officialId);
    const d = state.customDraft, preset = d.id === officialId;
    const protocol=preset?'openai-responses':normalizeGatewayProtocol(d.protocol);
    const protoPills = gatewayProtocols.map(([id,label]) =>
      `<button type="button" class="mini-seg ${protocol === id ? 'is-active' : ''}" data-draft-proto="${id}" aria-pressed="${protocol===id}">${escapeHtml(label)}</button>`
    ).join('');

    const exitOpts = availableExitOptions();
    const exitPills = exitOpts.map((ex) =>
      `<button type="button" class="mini-seg ${d.default_exit === ex.id ? 'is-active' : ''}" data-draft-exit="${ex.id}">${escapeHtml(ex.label)}</button>`
    ).join('');

    const fetchedPreview = (d.models || []).length
      ? `<div style="display:flex;flex-direction:column;gap:5px;">
           <span class="field-label">已获取 ${d.models.length} 个模型（点击可设为默认模型）：</span>
           <div class="effort-pills" style="max-height:110px;overflow-y:auto;">
             ${d.models.map((m) => `<button type="button" class="mini-seg mono ${(d.default_model || d.models[0]) === m ? 'is-active' : ''}" data-draft-defmod="${escapeHtml(m)}">${escapeHtml(m)}</button>`).join('')}
           </div>
         </div>`
      : '';

    const savedProvider=state.customProviders.find(p=>p.id===d.id);
    const limits=renderBudgetInputs({...savedProvider,...d});
    const presetBar = renderProviderPresetBar(d);
    const remoteConfig = renderRemoteQuotaConfig(d, savedProvider);
    return `
      <form id="customProviderForm" class="custom-form-box" data-official="${preset}">
        <div class="channel-form-head"><strong>${!d.id ? '新增 API 渠道' : (preset ? '编辑渠道：OpenAI 官方 API' : '编辑渠道：' + escapeHtml(d.name))}</strong>
          <div class="quota-actions">
            ${d.id ? '<button type="button" class="soft-btn is-sm" id="resetCustomDraftBtn">切换新建</button>' : ''}
            ${state.customProviders.length > 0 ? '<button type="button" class="soft-btn is-sm" id="closeCustomFormBtn">收起</button>' : ''}
          </div>
        </div>
        ${presetBar}
        ${preset ? `<label><span class="field-label">Base URL（官方地址）</span><input class="clean-input mono" value="${openAIBase}" readonly></label>
          <label for="cpKeyInp"><span class="field-label">${official ? 'OpenAI API Key（留空同步模型，输入新 Key 可替换）' : 'OpenAI API Key'}</span>
            <input id="cpKeyInp" class="clean-input mono" type="password" autocomplete="new-password" placeholder="输入 API Key" value="${escapeHtml(d.api_key)}" ${official ? '' : 'required'}></label>
          <div><span class="field-label">默认出口线路</span><div class="effort-pills">${exitPills}</div></div>
          ${limits}
          ${remoteConfig}
          ${renderProviderMountFields(protocol,d)}
          <div class="quota-actions"><button type="submit" class="solid-btn">${d.mount_pending?'重试挂载':'保存并同步模型'}</button></div>
          <div class="quota-note" role="status" id="officialKeyStatus">${escapeHtml(d.mount_status||'')}</div>` : `
        <div class="form-grid-2">
          <div>
            <label class="field-label">渠道名称</label>
            <input id="cpNameInp" class="clean-input" placeholder="输入渠道名称" value="${escapeHtml(d.name)}" required />
          </div>
          <div>
            <label class="field-label">Base URL（自动兼容末尾有无 /v1）</label>
            <input id="cpUrlInp" class="clean-input mono" placeholder="输入接口地址" value="${escapeHtml(d.base_url)}" required />
          </div>
        </div>
        <div>
          <label class="field-label">API Key${d.id ? '（留空则保持原已存密钥不变）' : ''}</label>
          <div style="display:flex;gap:8px;">
            <input id="cpKeyInp" type="password" class="clean-input mono" placeholder="${d.id ? '已加密保存，如需更换请输入新 Key' : '输入 API Key'}" value="${escapeHtml(d.api_key)}" ${d.id ? '' : 'required'} />
            <button type="button" class="soft-btn" id="fetchDraftModelsBtn">获取模型</button>
          </div>
        </div>
        <div>
          <span class="field-label">协议</span>
          <div class="effort-pills">${protoPills}</div>
        </div>
        <div>
          <span class="field-label">默认出口线路</span>
          <div class="effort-pills">${exitPills}</div>
        </div>
        <div id="cpFetchMsg" class="quota-note" hidden></div>
        ${fetchedPreview}
        ${limits}
        ${remoteConfig}
        ${renderProviderMountFields(protocol,d)}
        <div class="quota-actions"><button type="submit" class="solid-btn" id="saveCustomProvBtn">${d.mount_pending?'重试挂载':d.id?'保存修改':'保存渠道'}</button></div>
        <div class="quota-note" role="status" id="customProviderStatus">${escapeHtml(d.mount_status||'')}</div>`}
      </form>
    `;
  }

  // 限流时间仅保留月日与分钟，完整时间通过悬浮提示展示。
  function shortCooldownUntil(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    const year = String(new Date().getFullYear());
    return raw.replace(new RegExp(`(^|\\s)${year}[-/]`), '$1').replace(/(\d{1,2}:\d{2}):\d{2}/, '$1').trim();
  }

  // 仅接受真实且尚未到期的重置时间戳；累计额度与网关余额没有周期时不制造重置噪点。
  function quotaResetTimestamp(win) {
    for (const key of ['resets_at', 'reset_at', 'reset_time', 'reset_at_iso', 'reset_timestamp', 'reset_epoch']) {
      const ms = quotaTimestamp(win?.[key]);
      if (ms !== null && ms > Date.now()) return ms;
    }
    return null;
  }
  function quotaResetDateParts(ms) {
    const date = budgetSinceDate(ms);
    if (!date) return null;
    return {
      year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
      hour: date.getUTCHours(), minute: date.getUTCMinutes(),
    };
  }
  function quotaResetPad(value) { return String(value).padStart(2, '0'); }
  function formatQuotaResetClock(ms) {
    const parts = quotaResetDateParts(ms);
    const now = quotaResetDateParts(Date.now());
    if (!parts || !now) return '';
    const sameDay = parts.year === now.year && parts.month === now.month && parts.day === now.day;
    const clock = `${quotaResetPad(parts.hour)}:${quotaResetPad(parts.minute)}`;
    return sameDay ? clock : `${quotaResetPad(parts.month)}-${quotaResetPad(parts.day)} ${clock}`;
  }
  function formatQuotaResetShortSummary(win, credits = false) {
    if (credits) return formatQuotaResetSummary(win, credits);
    const ms = quotaResetTimestamp(win);
    if (ms === null) return '';
    const clock = formatQuotaResetClock(ms);
    const parts = quotaResetDateParts(ms);
    const now = quotaResetDateParts(Date.now());
    const sameDay = parts && now && parts.year === now.year && parts.month === now.month && parts.day === now.day;
    return sameDay ? `最近重置 ${clock}` : `${clock} 重置`;
  }
  function formatQuotaResetFullTitle(win) {
    const ms = quotaResetTimestamp(win);
    const parts = ms === null ? null : quotaResetDateParts(ms);
    if (!parts) return '';
    return `${appTimezoneInfo().label} ${parts.year}-${quotaResetPad(parts.month)}-${quotaResetPad(parts.day)} ${quotaResetPad(parts.hour)}:${quotaResetPad(parts.minute)}`;
  }
  function formatQuotaResetCountdown(ms) {
    const mins = Math.max(1, Math.ceil((ms - Date.now()) / 60000));
    if (mins >= 1440) return `${Math.floor(mins / 1440)}d ${Math.floor(mins % 1440 / 60)}h`;
    if (mins >= 60) return `${Math.floor(mins / 60)}h ${mins % 60}m`;
    return `${mins}m`;
  }
  function formatQuotaUpdatedAt(updatedAt) {
    const ms = quotaTimestamp(updatedAt);
    if (ms === null) return '';
    return `${formatRelativeMinutes(ms)} · ${formatBudgetSinceShort(ms)}`;
  }

  // 压缩刷新时间为相对时长优先的短文案，完整原文仍放入 title。
  function compactQuotaResetText(win, credits) {
    if (!credits) {
      return {text: formatQuotaResetSummary(win, false), title: formatQuotaResetFullTitle(win)};
    }
    const full = String(fmtResetTime(win, credits) || '').trim();
    if (!full || full.includes('暂未提供')) return { text: '', title: '' };
    const relative = full.match(/约\s*(\d+)\s*天\s*(\d+)\s*小时/);
    const hoursOnly = full.match(/约\s*(\d+)\s*小时\s*(\d+)\s*分/);
    const minutesOnly = full.match(/约\s*(\d+)\s*分钟/);
    if (relative) return { text: `${relative[1]}d${Number(relative[2]) ? ` ${relative[2]}h` : ''} 后刷新`, title: full };
    if (hoursOnly) return { text: `${hoursOnly[1]}h${Number(hoursOnly[2]) ? ` ${hoursOnly[2]}m` : ''} 后刷新`, title: full };
    if (minutesOnly) return { text: `${minutesOnly[1]}m 后刷新`, title: full };
    // 无相对时长时保留月日与时分，并明确这是刷新时间。
    let text = full.replace(/^(?:下次刷新|上次记录的刷新时间)[:：]\s*/, '')
      .replace(/（本地时间）|\(本地时间\)/g, '')
      .replace(/\b\d{4}[-/]/, '')
      .replace(/已到，请重新查询/, '已到')
      .replace(/\s*·\s*积分到期[:：].*$/, '')
      .trim();
    if (/积分到期[:：]/.test(full)) return { text: text || full, title: full };
    if (!text) return { text: '', title: '' };
    return { text: text.includes('刷新') ? text : `${text} 刷新`, title: full };
  }

  // 窗口公共前缀分组：仅有两个以上有效分组且每组至少两窗时启用。
  function compactQuotaWindowGroups(wins) {
    const groups = new Map();
    for (const win of wins) {
      const match = String(win?.label || '').match(/^(.+?)\s*[·•]\s*(.+)$/);
      if (!match) continue;
      const group = match[1].trim();
      if (!group) continue;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push({ ...win, label: match[2].trim() });
    }
    const list = [...groups.entries()].map(([name, items]) => ({ name, items }));
    // 存在未归组窗口时保留完整列表，避免分组渲染丢失数据。
    const groupedCount = list.reduce((sum, group) => sum + group.items.length, 0);
    return list.length >= 2 && groupedCount === wins.length && list.every(group => group.items.length >= 2) ? list : null;
  }

  function compactQuotaWindowLabel(label) {
    return String(label || '').trim()
      .replace(/\s*[·•]\s*[·•]\s*/g, ' · ')
      .replace(/^[·•]\s*/, '')
      .replace(/\s*[·•]\s*$/, '')
      .replace(/(\d+)\s*小时窗口$/, '$1 小时')
      .replace(/(\d+)\s*天周限额$/, '$1 天周')
      .replace(/^月度限额$/, '月度');
  }

  function renderQuotaWindowsHtml(wins, credits = false) {
    if (!Array.isArray(wins) || wins.length === 0) return '';
    const renderWindow = (win) => {
      const w = win || {};
      const used = Math.min(100, Math.max(0, Number(w.used_pct || 0)));
      const remNum = Math.max(0, 100 - used);
      const rem = Number.isInteger(remNum) ? String(remNum) : remNum.toFixed(1);
      const usedStr = Number.isInteger(used) ? String(used) : used.toFixed(1);
      const tone = w.__usageRateLimited ? 'is-err' : quotaWindowTone(w, credits);
      const clock = compactQuotaResetText(w, credits);
      const rightTxt = w.value_text
        ? `<span title="${escapeHtml(`剩余 ${rem}% · 已用 ${usedStr}%`)}">${escapeHtml(w.value_text)}</span>`
        : `<span class="mono" title="${escapeHtml(`剩余 ${rem}% · 已用 ${usedStr}%`)}">剩余 ${rem}%<span class="quota-rem-compat" hidden>余 ${rem}%</span></span>`;
      return `
        <div class="${w.is_primary ? 'quota-win-primary' : ''}">
          <div class="quota-win-top">
            <span class="${w.is_primary ? 'is-strong' : ''}">${escapeHtml(compactQuotaWindowLabel(w.label))}</span>
            ${rightTxt}
          </div>
          <div class="quota-bar-track"><div class="quota-bar-fill ${tone}" style="width:${remNum}%"></div></div>
          ${clock.text ? `<div class="quota-note" title="${escapeHtml(clock.title)}">${escapeHtml(clock.text)}</div>` : ''}
        </div>
      `;
    };
    if (!credits && wins.length >= 3) {
      const groups = compactQuotaWindowGroups(wins);
      if (groups) {
        return `<div class="quota-win-list is-grouped">${groups.map(group => `<div class="quota-win-group"><div class="quota-win-group-title">${escapeHtml(group.name)}</div><div class="quota-win-grid" style="--win-cols:${Math.min(3, group.items.length)}">${group.items.map(renderWindow).join('')}</div></div>`).join('')}</div>`;
      }
    }
    const listClass = !credits && wins.length >= 2 ? ' is-grid' : '';
    return `<div class="quota-win-list${listClass}">${wins.map(renderWindow).join('')}</div>`;
  }

  function fmtForecastTokens(n) {
    // fmtTokens 已统一支持 T/B/M/k，直接复用避免两套阈值。
    return fmtTokens(n);
  }
  function fmtForecastUsd(val, costKnown = true) {
    if (!costKnown || val === null || val === undefined || !Number.isFinite(Number(val))) return '—';
    return fmtUsd(Number(val));
  }
  function classifyForecastWindow(win) {
    if (!win || typeof win !== 'object') return '';
    const explicit = String(win.window || '').trim().toLowerCase();
    if (explicit === '5h' || explicit === 'weekly' || explicit === 'monthly') return explicit;
    const label = String(win.label || '').trim();
    if (!label) return '';
    if (/月度|月配额|月额度|monthly|month/i.test(label)) return 'monthly';
    if (/5\s*(?:h|hr|hrs|hour|hours|小时)|five_hour/i.test(label)) return '5h';
    if (/weekly|week|7\s*(?:d|天)|周限额|周额度|周/i.test(label)) return 'weekly';
    return '';
  }
  function forecastWindowTitle(kind) {
    return { '5h': '5 小时', weekly: '周限额', monthly: '月限额' }[kind] || '周限额';
  }
  function extractForecastGroup(label) {
    const clean = String(label || '').replace(/(?:\s*[·•\-]\s*|\s+)(?:5h|5\s*小时(?:窗口)?|weekly|7\s*天周限额|周限额|周额度|monthly|月度限额|月限额|月配额|月额度)$/i, '').trim();
    if (!clean || /^(?:5\s*小时(?:窗口)?|7\s*天周限额|周限额|周额度|月度限额|月限额|月配额|月额度)$/.test(clean)) return '';
    return clean;
  }
  function matchesForecastGroup(engine, group, model) {
    const lowG = String(group || '').toLowerCase();
    const lowM = String(model || '').toLowerCase();
    const mode = uiQuotaFamilyMode(engine);
    if (mode === 'agy_split') {
      if (lowG.includes('gemini')) return lowM.includes('gemini') || lowM === '';
      if (lowG.includes('claude') || lowG.includes('gpt')) return /claude|gpt|^o[134]/.test(lowM);
    }
    if (mode === 'claude_opus' && lowG.includes('opus')) return lowM.includes('opus');
    return true;
  }
  // 配额预测站点过滤：中国站与 credits 模式继续跳过，国际站仅周期额度模式放行。
  function isWorkbuddyForecastExcluded(quota) {
    if (!quota || !uiWorkbuddyFamily(quota.engine)) return false;
    const mode = String(quota.display_mode || quota.billing_mode || quota.quota_mode || '');
    if (mode === 'credits' || quota.credits_total != null) return true;
    if (uiWorkbuddyIntl(quota.engine)) return mode !== 'free_quota' && mode !== '';
    if (mode === 'free_quota') return false;
    const site = String(quota.site || '');
    if (site === 'China') return true;
    if (site === 'International') return false;
    return mode === 'credits';
  }
  function isWorkbuddyFreeQuotaForecastRow(row, quota) {
    const engine = row?.engine || quota?.engine;
    if (!uiWorkbuddyFamily(engine)) return false;
    const rowMode = String(row?.display_mode || row?.billing_mode || row?.quota_mode || '');
    const quotaMode = String(quota?.display_mode || quota?.billing_mode || quota?.quota_mode || '');
    if (rowMode === 'credits' || quotaMode === 'credits' || row?.credits_total != null || quota?.credits_total != null) return false;
    if (row?.kind === 'free_quota' || row?.window === 'free_quota' || rowMode === 'free_quota' || quotaMode === 'free_quota') return true;
    if (uiWorkbuddyIntl(engine)) return false;
    const site = String(row?.site || quota?.site || '');
    if (site === 'China') return false;
    return site === 'International';
  }
  // 国际站缺少后端预测明细时按配额卡片字段生成周期额度预测行，不含任何积分或美元费用字段。
  function workbuddyFreeQuotaForecasts(quota) {
    if (!quota?.logged_in) return [];
    const freeWin = Array.isArray(quota.windows)
      ? quota.windows.find(w => w && (w.kind === 'free_quota' || /免费/.test(String(w.label || ''))))
      : null;
    const nums = freeQuotaNumbers(quota);
    const usedPct = nums.pct;
    const known = isWorkbuddyFreeQuotaKnown(quota) && usedPct != null;
    const resetSource = freeWin || quota;
    const resetIso = String(quota.reset_at_iso || quota.limit_reset_at_iso || resetSource.reset_at_iso || '');
    const resetAt = quota.reset_at ?? resetSource.reset_at ?? 0;
    const base = {
      engine: uiWorkbuddyIntl(quota.engine) ? 'workbuddy_intl' : 'workbuddy',
      engine_name: quota.name || cleanEngineTitle(uiWorkbuddyIntl(quota.engine) ? 'workbuddy_intl' : 'workbuddy'),
      account_id: quota.account_id || '',
      account: quota.account || '',
      site: 'International',
      display_mode: 'free_quota',
      window: 'free_quota',
      kind: 'free_quota',
      label: '周期额度',
      group: '',
      reset_at: resetAt || 0,
      reset_at_iso: resetIso,
    };
    if (!known) {
      return [{
        ...base,
        quota_known: false,
        used_pct: null,
        remaining_pct: null,
        status: 'unknown',
        method: 'unknown',
        note: '限额未知 / 待刷新',
      }];
    }
    const clamped = Math.min(100, Math.max(0, Number(Number(usedPct).toFixed(2))));
    return [{
      ...base,
      quota_known: true,
      used_pct: clamped,
      remaining_pct: Number(Math.max(0, 100 - clamped).toFixed(2)),
      status: clamped >= 100 ? 'exhausted' : 'available',
      method: 'free_quota',
      note: '周期额度预测：按当前用量与重置时间跟踪周期耗尽与恢复',
    }];
  }
  function fallbackForecastsForQuota(quota, analytics) {
    if (!quota?.logged_in || isWorkbuddyForecastExcluded(quota) || uiWorkbuddyFamily(quota.engine)) return [];
    if (quota.display_mode === 'credits' && quota.site !== 'International') return [];
    const windows = Array.isArray(quota.windows) ? quota.windows : [];
    const stats = (analytics?.by_engine || []).find(row => row.engine === quota.engine) || {};
    const engineModels = (analytics?.by_model || []).filter(row => row && row.engine === quota.engine);
    const rows = [];
    const seen = new Set();
    for (const win of windows) {
      const kind = classifyForecastWindow(win);
      if (!kind || win.used_pct == null) continue;
      const group = extractForecastGroup(win.label);
      const key = `${group}|${kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const usedPct = Math.min(100, Math.max(0, Number(Number(win.used_pct).toFixed(2))));
      const remPct = Number(Math.max(0, 100 - usedPct).toFixed(2));

      // 优先按 analytics.by_model 逐模型按对应单价算费，不再一概而论。
      const matchedModels = usedPct > 0 ? engineModels.filter(m => matchesForecastGroup(quota.engine, group, m.model)) : [];
      let sampleTok = 0, sampleCost = 0, sampleTurns = 0, unpricedTok = 0;
      const rawBreakdown = [];
      if (usedPct > 0 && matchedModels.length) {
        const modelSumTok = matchedModels.reduce((s, m) => s + positive(m.tokens), 0);
        const todayTok = positive(stats.today_tokens);
        const ratio = kind === '5h' && modelSumTok > 0 && todayTok > 0 && todayTok < modelSumTok ? (todayTok / modelSumTok) : 1;
        for (const m of matchedModels) {
          const inp = Math.round(positive(m.input_tokens) * ratio);
          const ca = Math.round(positive(m.cached_tokens) * ratio);
          const out = Math.round(positive(m.output_tokens) * ratio);
          const tok = Math.round(positive(m.tokens || (positive(m.input_tokens) + positive(m.output_tokens))) * ratio);
          const { cost, known, pricing } = calcModelCostUsd(m.model, quota.engine, inp, ca, out, positive(m.cost_usd) * ratio);
          sampleTok += tok;
          sampleTurns += positive(m.turns ?? m.turn_count);
          if (known) sampleCost += cost;
          else unpricedTok += tok;
          rawBreakdown.push({ model: m.model || '', turns: positive(m.turns ?? m.turn_count), tokens: tok, cost_usd: Number(cost.toFixed(4)), cost_known: known, pricing });
        }
      } else if (usedPct > 0) {
        const totalTok = positive(stats.tokens);
        const totalCost = positive(stats.cost_usd);
        const todayTok = positive(stats.today_tokens);
        const todayCost = stats.today_cost_usd != null ? positive(stats.today_cost_usd) : (totalTok > 0 ? totalCost * (todayTok / totalTok) : 0);
        sampleTok = kind === '5h' ? todayTok : totalTok;
        sampleCost = kind === '5h' ? todayCost : totalCost;
        sampleTurns = positive(kind === '5h' ? stats.today_turns : stats.turns);
      }
      const costKnown = sampleCost > 0;
      const canEst = usedPct > 0 && sampleTok > 0;
      const scale = canEst ? 100 / usedPct : 0;
      const estLimitTokens = canEst ? Math.round(sampleTok * scale) : null;
      const estRemTokens = estLimitTokens != null ? Math.round(estLimitTokens * remPct / 100) : null;
      const estLimitCost = canEst && costKnown ? Number((sampleCost * scale).toFixed(2)) : null;
      const estRemCost = estLimitCost != null ? Number((estLimitCost * remPct / 100).toFixed(2)) : null;

      const rateSigs = new Set();
      const modelBreakdown = rawBreakdown.sort((a, b) => (b.cost_usd - a.cost_usd) || (b.tokens - a.tokens)).map(mb => {
        if (mb.cost_known && mb.pricing) rateSigs.add(`${mb.pricing.in_per_1m}|${mb.pricing.cache_per_1m}|${mb.pricing.out_per_1m}`);
        const estTok = (estLimitCost != null && estLimitCost > 0 && mb.cost_known && mb.cost_usd > 0 && mb.tokens > 0)
          ? Math.round(estLimitCost / (mb.cost_usd / mb.tokens))
          : null;
        return { ...mb, est_limit_tokens: estTok };
      });
      const mixedModels = rateSigs.size > 1;
      rows.push({
        engine: quota.engine,
        engine_name: quota.name || cleanEngineTitle(quota.engine),
        account: quota.account || '',
        window: kind,
        label: group ? `${group} · ${forecastWindowTitle(kind)}` : forecastWindowTitle(kind),
        group,
        used_pct: usedPct,
        remaining_pct: remPct,
        window_tokens: sampleTok,
        window_unpriced_tokens: unpricedTok,
        window_cost_usd: Number(sampleCost.toFixed(4)),
        window_turns: sampleTurns,
        sample_tokens: sampleTok,
        sample_cost_usd: Number(sampleCost.toFixed(4)),
        sample_turns: sampleTurns,
        sample_pct: usedPct,
        cost_known: costKnown,
        mixed_models: mixedModels,
        model_breakdown: modelBreakdown,
        est_limit_tokens: estLimitTokens,
        est_remaining_tokens: estRemTokens,
        est_limit_cost_usd: estLimitCost,
        est_remaining_cost_usd: estRemCost,
        method: canEst ? 'fallback' : 'insufficient',
        note: canEst
          ? `近似估算（按各模型对应单价计费，基于本机${kind === '5h' ? '今日' : `${Number(analytics?.days || state.usageDays || 7)}日`}消耗，后端重载后切换精确窗口校准）`
          : (usedPct <= 0 ? '当前窗口尚未消耗额度，产生消耗后将自动预测' : '本机暂无对应 Token 记录，暂无法推算总量'),
      });
    }
    return rows;
  }
  function forecastsForQuota(quota, data) {
    const isWb = uiWorkbuddyFamily(quota?.engine);
    if (isWb && isWorkbuddyForecastExcluded(quota)) return [];
    const intlFree = isWb && !isWorkbuddyForecastExcluded(quota);
    if (Array.isArray(quota?.forecasts) && (quota.forecasts.length || !intlFree)) return quota.forecasts;
    const fromTop = Array.isArray(data?.quota_forecasts)
      ? data.quota_forecasts.filter(item => item && item.engine === quota?.engine)
      : null;
    if (fromTop && fromTop.length) return fromTop;
    if (Object.hasOwn(data || {}, 'quota_forecasts')) {
      return intlFree ? workbuddyFreeQuotaForecasts(quota) : [];
    }
    if (intlFree) return workbuddyFreeQuotaForecasts(quota);
    return fallbackForecastsForQuota(quota, data?.usage || data?.analytics || {});
  }
  function renderForecastModels(row) {
    const items = Array.isArray(row?.model_breakdown) ? row.model_breakdown : [];
    if (!items.length) return '';
    return `<div class="forecast-models mono">${items.slice(0, 5).map(mb => {
      const rawModel = String(mb.model || '未识别模型');
      const name = formatFriendlyModelName(rawModel);
      const pr = mb.pricing;
      const rateTxt = pr?.pricing_known ? `$${pr.in_per_1m}/$${pr.cache_per_1m}/$${pr.out_per_1m}` : '未登记单价';
      const costTxt = mb.cost_known ? fmtUsd(mb.cost_usd || 0) : '未计价';
      const eqTxt = mb.est_limit_tokens ? ` · <span style="white-space:nowrap">单模上限</span> ≈ ${fmtForecastTokens(mb.est_limit_tokens)}` : '';
      return `<div class="forecast-model-row"><span class="forecast-model-name" title="${escapeHtml(rawModel)}">${escapeHtml(name)} <small>(${escapeHtml(rateTxt)})</small></span><span>${fmtForecastTokens(mb.tokens || 0)} / ${escapeHtml(costTxt)}${eqTxt}</span></div>`;
    }).join('')}</div>`;
  }
  // 周期额度文案兜底：过滤任何可能混入的积分或费用字样。
  function safeFreeQuotaText(value, fallback = '') {
    const text = String(value || '').trim();
    if (!text || /积分|费用|\$|USD|usd/i.test(text)) return fallback;
    return text;
  }
  // 周期额度百分比展示：pct 无法确认时保持 null，绝不回退成 0%。
  function freeQuotaDisplayParts(row) {
    const nums = freeQuotaNumbers(row);
    const pct = nums.pct == null ? null : Number(Number(nums.pct).toFixed(1));
    let remPct = row?.remaining_pct != null && Number.isFinite(Number(row.remaining_pct))
      ? Math.min(100, Math.max(0, Number(Number(row.remaining_pct).toFixed(1))))
      : null;
    if (remPct == null && pct != null) remPct = Number(Math.max(0, 100 - pct).toFixed(1));
    if (remPct == null && nums.total != null && nums.total > 0 && nums.remain != null) {
      remPct = Number(Math.min(100, Math.max(0, nums.remain * 100 / nums.total)).toFixed(1));
    }
    return { nums, pct, remPct };
  }
  function renderCardForecastStrip(quota, data) {
    if (uiWorkbuddyFamily(quota?.engine) && isWorkbuddyForecastExcluded(quota)) return '';
    const allRows = forecastsForQuota(quota, data);
    const freeRows = allRows.filter(r => isWorkbuddyFreeQuotaForecastRow(r, quota));
    if (freeRows.length) {
      return `
        <div class="quota-forecast-inline mono" data-forecast-free-quota="1">
          ${freeRows.map(r => {
            const label = safeFreeQuotaText(r.label, '周期额度');
            const known = isWorkbuddyFreeQuotaKnown(r);
            if (!known) {
              return `<div class="forecast-inline-row"><span>${escapeHtml(label)}：限额未知 / 待刷新</span></div>`;
            }
            const { pct, remPct } = freeQuotaDisplayParts(r);
            const exhausted = r.status === 'exhausted' || (pct != null && pct >= 100);
            const resetSource = { reset_at: r.reset_at, reset_at_iso: r.reset_at_iso, reset_text: r.reset_text };
            const hasReset = quotaTimestamp(resetSource.reset_at) != null || quotaTimestamp(resetSource.reset_at_iso) != null || Boolean(resetSource.reset_text);
            const resetTxt = hasReset ? fmtResetTime(resetSource, false) : '';
            const pctText = pct == null ? '占比未知' : `已用 ${pct}%`;
            const remText = remPct == null ? '—' : `剩余 ${remPct}%`;
            return `<div class="forecast-inline-row"><span>${escapeHtml(label)}：${pctText} · ${remText}${resetTxt ? ` · ${escapeHtml(resetTxt)}` : ''} · ${exhausted ? '已耗尽（等待重置恢复）' : '耗尽预测：当前周期内仍可用'}</span><span class="forecast-inline-est">周期额度</span></div>`;
          }).join('')}
        </div>
      `;
    }
    const rows = allRows.filter(r => r.est_limit_tokens != null && r.est_limit_tokens > 0);
    if (!rows.length) return '';
    return `
      <div class="quota-forecast-inline mono">
        ${rows.map(r => {
          const kindLbl = { '5h': '5h 限额', weekly: '周限额', monthly: '月限额' }[r.window] || '限额';
          const prefix = r.group ? `${r.group} · ${kindLbl}` : kindLbl;
          // 左右两侧必须同源：增量校准用校准段样本，周期推算用整窗样本，避免一算就矛盾。
          const isDelta = r.method === 'delta';
          const sampleTok = isDelta ? (r.sample_tokens || 0) : (r.window_tokens || 0);
          const sampleCost = isDelta ? (r.sample_cost_usd || 0) : (r.window_cost_usd || 0);
          const samplePct = isDelta ? (r.sample_pct || 0) : (r.used_pct || 0);
          const costKnown = r.cost_known || sampleCost > 0;
          const usedTxt = isDelta
            ? `校准段 +${Number(Number(samplePct).toFixed(1))}% 对应 <strong>${fmtForecastTokens(sampleTok)}</strong> (${escapeHtml(fmtForecastUsd(sampleCost, costKnown))})`
            : `已用 <strong>${fmtForecastTokens(sampleTok)}</strong> (${escapeHtml(fmtForecastUsd(sampleCost, costKnown))}) / 消耗 <strong>${Number(Number(samplePct).toFixed(1))}%</strong>`;
          // 单价明细已移至消耗统计页，配额卡只保留直白预测结论。
          return `<div class="forecast-inline-row"><span>${escapeHtml(prefix)}：${usedTxt}</span><span class="forecast-inline-est">预测上限 <strong>≈ ${fmtForecastTokens(r.est_limit_tokens)}</strong> (${escapeHtml(fmtForecastUsd(r.est_limit_cost_usd, r.cost_known))})</span></div>`;
        }).join('')}
      </div>
    `;
  }
  // 后端统计新鲜度锚点：date_key 跨日或 revision 变更后，旧窗口归档一律淘汰。
  function analyticsFreshnessStamp(an) {
    return {dateKey: String(an?.date_key || ''), revision: String(an?.revision || '')};
  }
  function analyticsFreshnessMatches(a, b) {
    if (!a || !b) return true;
    const left = analyticsFreshnessStamp(a), right = analyticsFreshnessStamp(b);
    if (!left.dateKey && !left.revision && !right.dateKey && !right.revision) return true;
    return left.dateKey === right.dateKey && left.revision === right.revision;
  }
  // 同源归档各窗口统计，外部整体重设 usageCache 时不会读到全局旧缓存。
  function mergeUsageAnalyticsByDays(prevCache, nextData) {
    if (!nextData || typeof nextData !== 'object') return;
    const todayKey = getTodayDateKeyCn();
    const quotasOnly = nextData?.quotas_only === true;
    const incoming = nextData?.analytics || nextData?.usage;
    const map = {};
    const keep = item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const days = Number(item.days);
      if (!(days > 0)) return false;
      // 任何跨天旧档都不得进入新缓存与 localStorage。
      if (isUsageAnalyticsStaleDay(item, todayKey)) return false;
      if (!quotasOnly && incoming && item !== incoming
        && !isUsageAnalyticsCompatible(item, incoming, todayKey)) return false;
      return true;
    };
    for (const item of Object.values(isCurrentUsageCacheSnapshot(prevCache) ? prevCache.analytics_by_days || {} : {})) {
      if (keep(item)) map[String(Number(item.days))] = item;
    }
    const previousAnalytics = isCurrentUsageCacheSnapshot(prevCache) ? prevCache.analytics || prevCache.usage : null;
    for (const item of [previousAnalytics, incoming]) {
      if (keep(item)) map[String(Number(item.days))] = item;
    }
    if (Object.keys(map).length) nextData.analytics_by_days = map;
  }

  // 汇总每日明细并补算前端排行所需的份额和平均耗时。
  function deriveUsageBreakdown(daily, field, key) {
    const rows = new Map();
    const numericFields = ['tokens', 'total_tokens', 'input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd', 'turns', 'turn_count', 'duration_ms'];
    for (const day of daily) {
      for (const item of Array.isArray(day?.[field]) ? day[field] : []) {
        if (!item || typeof item !== 'object') continue;
        if (field === 'by_model' && !item.model && !item.engine) continue;
        if (field !== 'by_model' && !item[key]) continue;
        const id = field === 'by_model' ? `${item.engine || ''}\0${item.model || ''}` : String(item[key]);
        if (!rows.has(id)) {
          const init = {...item, _weighted_ms: 0};
          for (const name of numericFields) if (name in init) init[name] = 0;
          rows.set(id, init);
        }
        const row = rows.get(id);
        for (const name of numericFields) {
          const raw = Number(item[name]);
          if (Number.isFinite(raw)) {
            const prev = Number(row[name]);
            row[name] = (prev > 0 ? prev : 0) + (raw > 0 ? raw : 0);
          }
        }
        // 任意一天的费用已知即视为费用已知，避免首日 cost_known=false 覆盖后续真实费用。
        if (item.cost_known === true) row.cost_known = true;
        const avgMs = Number(item.avg_ms), turns = Number(item.turns ?? item.turn_count);
        row._weighted_ms = (row._weighted_ms || 0)
          + (Number.isFinite(avgMs) && avgMs > 0 ? avgMs : 0) * (Number.isFinite(turns) && turns > 0 ? turns : 0);
      }
    }
    const totalTokens = [...rows.values()].reduce((sum, row) => sum + positive(row.tokens), 0);
    return [...rows.values()].map(row => {
      const turns = positive(row.turns ?? row.turn_count);
      const {_weighted_ms, ...result} = row;
      result.share_pct = totalTokens ? Number((positive(result.tokens) * 100 / totalTokens).toFixed(1)) : 0;
      result.avg_ms = turns ? Math.round((_weighted_ms || 0) / turns) : 0;
      if (typeof result.cost_usd === 'number') result.cost_usd = Number(result.cost_usd.toFixed(6));
      return result;
    }).sort((a, b) => positive(b.tokens) - positive(a.tokens));
  }

  // 按账号汇总区间消耗并保留展示元数据，供宽窗口派生 7 天时补齐 by_account。
  function deriveUsageAccountBreakdown(daily, lastIsToday, lastDay) {
    const rows = new Map();
    const sumFields = ['tokens', 'total_tokens', 'input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd', 'turns', 'calls'];
    for (const day of Array.isArray(daily) ? daily : []) {
      for (const item of Array.isArray(day?.by_account) ? day.by_account : []) {
        if (!item || typeof item !== 'object') continue;
        const rawId = String(item.account_id ?? item.accountId ?? '').trim();
        const id = rawId || `${String(item.engine || '')}\0${String(item.account_label || item.account_name || '')}`;
        let row = rows.get(id);
        if (!row) {
          // 首次出现时保留账号展示元数据（名称、邮箱、激活态等），只拷贝原始标量避免嵌套数组共享。
          row = {account_id: item.account_id ?? '', _weighted_ms: 0};
          for (const [key, value] of Object.entries(item)) {
            if (sumFields.includes(key) || key === 'models' || key === '_weighted_ms') continue;
            if (value === null || typeof value !== 'object') row[key] = value;
          }
          for (const field of sumFields) row[field] = 0;
          rows.set(id, row);
        }
        for (const field of sumFields) {
          const raw = Number(item[field]);
          if (Number.isFinite(raw) && raw > 0) row[field] += raw;
        }
        if (item.cost_known === true) row.cost_known = true;
        row._weighted_ms += positive(item.avg_ms) * positive(item.turns ?? item.turn_count ?? item.calls);
      }
    }
    const lastRows = lastIsToday && Array.isArray(lastDay?.by_account) ? lastDay.by_account : [];
    const result = [...rows.values()].map(row => {
      const lastRow = lastRows.find(item => {
        if (!item || typeof item !== 'object') return false;
        const sameId = String(item.account_id ?? item.accountId ?? '').trim() === String(row.account_id ?? '').trim();
        if (!sameId) return false;
        const a = String(item.engine || '').trim(), b = String(row.engine || '').trim();
        return !a || !b || a === b || (uiWorkbuddyFamily(a) && uiWorkbuddyFamily(b));
      });
      const {_weighted_ms, ...clean} = row;
      const turns = positive(clean.turns ?? clean.calls);
      const totalTokens = positive(clean.tokens) || positive(clean.total_tokens);
      return {
        ...clean,
        cost_usd: Number(positive(clean.cost_usd).toFixed(6)),
        turns: positive(clean.turns),
        cache_hit_pct: positive(clean.input_tokens) ? Number((positive(clean.cached_tokens) * 100 / positive(clean.input_tokens)).toFixed(1)) : 0,
        total_tokens: positive(clean.total_tokens) || positive(clean.tokens),
        tokens: totalTokens,
        avg_ms: turns ? Math.round((_weighted_ms || 0) / turns) : 0,
        today_tokens: lastRow ? positive(lastRow.tokens ?? lastRow.total_tokens) : 0,
        today_turns: lastRow ? positive(lastRow.turns ?? lastRow.turn_count ?? lastRow.calls) : 0,
        today_cost_usd: lastRow ? positive(lastRow.cost_usd) : 0,
      };
    }).sort((a, b) => positive(b.total_tokens) - positive(a.total_tokens));
    const totalTokens = result.reduce((sum, row) => sum + positive(row.total_tokens), 0);
    return result.map(row => ({
      ...row,
      share_pct: totalTokens ? Number((positive(row.total_tokens) * 100 / totalTokens).toFixed(1)) : 0,
    }));
  }

  // 宽窗口派生结果按快照对象与当日键缓存，连续切回同一窗口时避免重复汇总。
  const usageDerivedWindowCache = new WeakMap();
  // 命中同档快照；仅有更宽窗口时按天精确派生，避免等待网络。
  function resolveCachedUsageAnalytics(cache, targetDays) {
    if (!cache || typeof cache !== 'object') return {hit: null, exact: false};
    const todayKey = getTodayDateKeyCn();
    const currentAnalytics = cache.analytics || cache.usage;
    const reference = currentAnalytics && typeof currentAnalytics === 'object' ? currentAnalytics : null;
    const usable = item => Boolean(item && typeof item === 'object' && !Array.isArray(item))
      && !isUsageAnalyticsStaleDay(item, todayKey)
      && (!reference || item === reference || isUsageAnalyticsCompatible(item, reference, todayKey));
    if (usable(currentAnalytics) && Number(currentAnalytics?.days) === targetDays) return {hit: currentAnalytics, exact: true};
    const key = String(targetDays);
    const archived = cache.analytics_by_days?.[key];
    if (usable(archived) && Number(archived?.days) === targetDays) return {hit: archived, exact: true};
    const widerCandidates = [currentAnalytics || cache.usage, ...Object.values(cache.analytics_by_days || {})];
    const isWiderCandidate = item => Boolean(item && typeof item === 'object' && !Array.isArray(item))
      && Number(item?.days) > targetDays && Array.isArray(item?.daily) && item.daily.length >= targetDays;
    // 优先今日宽窗口；无今日宽窗口时允许用跨天旧快照降级派生（exact 仍为 false，并触发刷新）。
    const wider = widerCandidates.find(item =>
      isWiderCandidate(item) && !isUsageAnalyticsStaleDay(item, todayKey))
      || widerCandidates.find(isWiderCandidate);
    if (!wider) {
      // 无更宽窗口可用时，同日另一档旧 revision 归档可作乐观首帧兜底；仍以 exact:false 触发后台刷新。
      const fallback = cache.analytics_by_days?.[key];
      if (fallback && typeof fallback === 'object' && !Array.isArray(fallback)
        && Number(fallback.days) === targetDays && !isUsageAnalyticsStaleDay(fallback, todayKey)) {
        return {hit: fallback, exact: false};
      }
      return {hit: null, exact: false};
    }
    const derivedCacheKey = `${targetDays}|${todayKey}`;
    const cachedDerived = usageDerivedWindowCache.get(wider)?.get(derivedCacheKey);
    if (cachedDerived) return {hit: cachedDerived, exact: false};
    const daily = wider.daily.slice(-targetDays);
    const sum = field => daily.reduce((total, day) => total + positive(day?.[field]), 0);
    // 只有末日确为当前应用时区今日时才把末日桶当作 today_tokens，避免 30 天旧快照误报今日消耗。
    const lastDay = daily.at(-1);
    const lastIsToday = normalizeUsageDayKey(lastDay?.date, todayKey) === todayKey;
    const totals = {
      turns: sum('turns'),
      today_tokens: lastIsToday ? positive(lastDay?.tokens) : 0,
      total_tokens: sum('tokens'),
      input_tokens: sum('input_tokens'),
      cached_tokens: sum('cached_tokens'),
      output_tokens: sum('output_tokens'),
      cost_usd: Number(sum('cost_usd').toFixed(6)),
      cache_hit_pct: sum('input_tokens') ? Number((sum('cached_tokens') * 100 / sum('input_tokens')).toFixed(1)) : 0,
    };
    const matchEngine = (a, b) => {
      const ea = String(a || '').trim(), eb = String(b || '').trim();
      return ea === eb || (uiWorkbuddyFamily(ea) && uiWorkbuddyFamily(eb));
    };
    const lastDayEngines = lastIsToday && Array.isArray(lastDay?.by_engine) ? lastDay.by_engine : [];
    // 派生汇总的今日口径必须与末日桶严格一致，避免与今日总消耗、活跃账号和环比自相矛盾。
    const byEngine = deriveUsageBreakdown(daily, 'by_engine', 'engine').map(row => {
      const lastRow = lastDayEngines.find(item => item && matchEngine(item.engine, row?.engine));
      return {
        ...row,
        today_tokens: lastRow ? positive(lastRow.tokens ?? lastRow.total_tokens) : 0,
        today_turns: lastRow ? positive(lastRow.turns ?? lastRow.turn_count) : 0,
        today_cost_usd: lastRow ? positive(lastRow.cost_usd) : 0,
      };
    });
    const hit = {
      days: targetDays, totals, daily,
      by_engine: byEngine,
      by_model: deriveUsageBreakdown(daily, 'by_model', 'model'),
      by_account: deriveUsageAccountBreakdown(daily, lastIsToday, lastDay),
      all_time_by_engine: wider.all_time_by_engine,
      date_key: usageAnalyticsDateKey(wider, todayKey) || todayKey,
      revision: wider.revision || '',
    };
    let entries = usageDerivedWindowCache.get(wider);
    if (!entries) {
      entries = new Map();
      usageDerivedWindowCache.set(wider, entries);
    }
    entries.set(derivedCacheKey, hit);
    return {hit, exact: false};
  }

  let usageDaysAbort = null;
  let usageDaysSwitch = null;
  let usageDaysSwitchSeq = 0;
  let usageDaysPrefetchAbort = null;
  let usageDaysPrefetchTimer = null;
  let usageAnalyticsSeq = 0;
  let usageAnalyticsLoad = null;

  // 后台低优先级补齐另一档统计；只写 analytics_by_days，不抢占当前展示窗口。
  async function prefetchUsageAnalyticsDays(days) {
    const targetDays = Number(days) === 30 ? 30 : 7;
    if (!state.usageCache || targetDays === state.usageDays) return false;
    if (state.usageAnalyticsStale !== true && resolveCachedUsageAnalytics(state.usageCache, targetDays).exact) return true;
    usageDaysPrefetchAbort?.abort();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    usageDaysPrefetchAbort = controller;
    const identity = usageIdentity;
    try {
      const res = await apiFetch(`/api/usage/summary?days=${targetDays}&analytics_only=1&include_cycles=0`, {
        silent: true, signal: controller?.signal, timeoutMs: 15000,
        timeoutMessage: '用量统计预取超时',
      });
      const analytics = res?.analytics || res?.usage;
      if (identity !== usageIdentity || !state.usageCache
        || Number(res?.days ?? analytics?.days) !== targetDays
        || Number(analytics?.days) !== targetDays) return false;
      state.usageCache = archiveUsageAnalytics(state.usageCache, analytics);
      // 预取完成时若用户已切到该窗口但主统计尚未对齐，自动合入并重绘消除旧窗口滞留。
      let mergedMain = false;
      if (state.usageDays === targetDays && Number(state.usageCache?.analytics?.days) !== targetDays) {
        const merged = withUsageAnalytics(state.usageCache, analytics, targetDays);
        if (merged) {
          state.usageCache = merged;
          mergedMain = true;
        }
      }
      persistUsageSnapshot();
      if (mergedMain) redrawUsageAnalyticsPane();
      return true;
    } catch (_) {
      return false;
    } finally {
      if (usageDaysPrefetchAbort === controller) usageDaysPrefetchAbort = null;
    }
  }

  function scheduleUsageDaysPrefetch(currentDays = state.usageDays, delay = 200) {
    const targetDays = Number(currentDays) === 30 ? 7 : 30;
    if (!state.usageCache) return;
    if (state.usageAnalyticsStale !== true && resolveCachedUsageAnalytics(state.usageCache, targetDays).exact) return;
    if (usageDaysPrefetchTimer && typeof clearTimeout === 'function') clearTimeout(usageDaysPrefetchTimer);
    usageDaysPrefetchTimer = setTimeout(() => {
      usageDaysPrefetchTimer = null;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => { void prefetchUsageAnalyticsDays(targetDays); }, {timeout: 2000});
      } else {
        void prefetchUsageAnalyticsDays(targetDays);
      }
    }, delay);
  }

  async function changeUsageDays(days) {
    const targetDays = Number(days);
    if (![7, 30].includes(targetDays)) return;
    // 新切换立即取消旧统计请求与后台预取，并推进独立切换序号取代旧切换。
    usageDaysAbort?.abort();
    usageDaysPrefetchAbort?.abort();
    ++usageAnalyticsSeq;
    const switchSeq = ++usageDaysSwitchSeq;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    usageDaysAbort = controller;
    // 仍推进全局请求序号使旧汇总响应失效，但本切换响应只认独立切换序号，不被其它失效动作静默丢弃。
    ++state.usageReqSeq;
    const previous = state.usageDays;
    const previousCache = state.usageCache;
    const prevAnalytics = currentUsageAnalytics(previousCache);
    // 回滚基准取切换前实际匹配的缓存窗口，避免连点 30 天后失败回滚到 30 高亮 + 7 天数据。
    const cachedPreviousDays = Number(previousCache?.analytics?.days);
    const committedDays = [7, 30].includes(cachedPreviousDays)
      ? cachedPreviousDays
      : ([7, 30].includes(Number(previous)) && Number(previous) !== targetDays
        ? Number(previous)
        : (targetDays === 30 ? 7 : 30));
    const committedAnalytics = (previousCache?.analytics && Number(previousCache.analytics.days) === committedDays
      ? previousCache.analytics
      : null)
      || (previousCache?.usage && Number(previousCache.usage.days) === committedDays ? previousCache.usage : null)
      || (previousCache?.analytics_by_days?.[String(committedDays)]
        && Number(previousCache.analytics_by_days[String(committedDays)].days) === committedDays
        ? previousCache.analytics_by_days[String(committedDays)] : null)
      || (prevAnalytics && Number(prevAnalytics.days) === committedDays ? prevAnalytics : null);
    // 请求前保存日期锁，异步响应返回时恢复仍属于目标窗口的选择。
    const desiredSelectedDate = state.usageSelectedDate;
    state.usageDays = targetDays;
    const {hit: cachedAnalytics, exact} = resolveCachedUsageAnalytics(state.usageCache, targetDays);
    let optimisticSig = '';
    let optimisticContentSig = '';
    let appliedCache = false;
    if (cachedAnalytics && state.usageCache) {
      const nextCache = withUsageAnalytics(state.usageCache, cachedAnalytics, targetDays);
      if (nextCache) {
        state.usageCache = nextCache;
        optimisticSig = exact ? usageAnalyticsSignature(cachedAnalytics) : '';
        // 无论精确命中还是宽窗口派生，都记录不含 revision 的实质内容签名，供响应返回时跳过无变化重绘。
        optimisticContentSig = usageAnalyticsContentSignature(cachedAnalytics);
        appliedCache = true;
        // 命中缓存：按钮、徽标、KPI、SVG 与排行在同一次同步提交中原子更新。
        redrawUsageAnalyticsPane();
        if (!exact) syncUsageDaysControlsDom(targetDays, true);
      }
    }
    if (!appliedCache) {
      // 冷窗口或归档校验失败时也必须在首个 await 前反馈按钮状态，不伪造旧窗口统计。
      syncUsageDaysControlsDom(targetDays, true);
    }
    const flight = {days: targetDays, promise: null, settled: false};
    usageDaysSwitch = flight;
    flight.promise = (async () => {
      try {
        const res = await apiFetch(`/api/usage/summary?days=${targetDays}&analytics_only=1&include_cycles=0`, {
          silent: true, signal: controller?.signal, timeoutMs: 15000,
          timeoutMessage: '用量统计切换超时，请重试',
        });
        if (switchSeq !== usageDaysSwitchSeq || state.usageDays !== targetDays) return false;
        const nextAnalytics = res?.analytics || res?.usage;
        if (Number(res?.days ?? nextAnalytics?.days) !== targetDays
          || Number(nextAnalytics?.days) !== targetDays) {
          throw new Error('用量统计窗口数据校验失败，请重试');
        }
        // 飞行期间缓存被清空时主动拉取目标窗口完整快照，避免按钮高亮却无对应统计。
        if (!state.usageCache) {
          await refreshUsageView(true, false, false);
          if (switchSeq !== usageDaysSwitchSeq || state.usageDays !== targetDays) return false;
          if (!state.usageCache || Number(currentUsageAnalytics(state.usageCache)?.days) !== targetDays) {
            throw new Error('用量统计窗口数据校验失败，请重试');
          }
          flight.settled = true;
          redrawUsageAnalyticsPane();
          syncUsageDaysControlsDom(targetDays, false);
          return true;
        }
        let restoredDate = false;
        if (desiredSelectedDate && !state.usageSelectedDate && Array.isArray(nextAnalytics.daily)
          && nextAnalytics.daily.some(d => d?.date === desiredSelectedDate)) {
          state.usageSelectedDate = desiredSelectedDate;
          restoredDate = true;
        }
        // 轻量响应只合并统计字段，保留原缓存中的配额、渠道、出口与网关数据。
        const nextCache = withUsageAnalytics(state.usageCache, nextAnalytics, targetDays);
        if (!nextCache) throw new Error('用量统计窗口数据校验失败，请重试');
        state.usageCache = nextCache;
        state.usageAnalyticsStale = false;
        persistUsageSnapshot();
        flight.settled = true;
        const bodyEl = usageBody();
        const viewMounted = typeof window !== 'undefined' && Boolean(window.HTMLElement && bodyEl
          && ((bodyEl.querySelector?.('#usageAnalyticsPane') instanceof window.HTMLElement)
            || (bodyEl.querySelector?.('[data-usage-workbench]') instanceof window.HTMLElement)));
        const contentUnchanged = Boolean(optimisticContentSig
          && optimisticContentSig === usageAnalyticsContentSignature(nextAnalytics));
        const exactUnchanged = Boolean(!optimisticContentSig && optimisticSig
          && optimisticSig === usageAnalyticsSignature(nextAnalytics));
        if (viewMounted && !restoredDate && (contentUnchanged || exactUnchanged)) {
          // 后台响应仅 revision 更新或窗口派生内容一致时，保留首次渲染的 DOM/SVG 与鼠标悬浮态。
          syncUsageDaysControlsDom(targetDays, false);
        } else {
          redrawUsageAnalyticsPane();
        }
        return true;
      } catch (error) {
        if (switchSeq === usageDaysSwitchSeq && state.usageDays === targetDays) {
          const base = state.usageCache || previousCache;
          if (base && committedAnalytics) {
            state.usageCache = withUsageAnalytics(base, committedAnalytics, committedDays) || previousCache || base;
          } else if (previousCache && Number(previousCache.analytics?.days) === committedDays) {
            state.usageCache = previousCache;
          } else if (base) {
            state.usageCache = base;
          }
          state.usageDays = committedDays;
          flight.settled = true;
          if (desiredSelectedDate && !state.usageSelectedDate) state.usageSelectedDate = desiredSelectedDate;
          redrawUsageAnalyticsPane();
          syncUsageDaysControlsDom(committedDays, false);
          showToast(error.message);
        }
        return false;
      } finally {
        if (usageDaysSwitch === flight) usageDaysSwitch = null;
        if (usageDaysAbort === controller) usageDaysAbort = null;
      }
    })();
    return flight.promise;
  }
  function handleUsageChoice(target) {
    const button = target.closest('[data-low-balance-toggle],button[data-low-balance-save],[data-low-balance-close],[data-usage-rank-tab],[data-usage-rank-more],[data-usage-metric],[data-usage-engine-filter],[data-quota-card-refresh],[data-load-acct-quotas],[data-usage-switch-acct],[data-acct-toggle],[data-acct-expand-all],[data-acct-show-more],[data-usage-select],[data-usage-acct-day],[data-usage-acct-scope],[data-usage-mobile-close],[data-usage-alert-jump]');
    if (!button) return false;
    if (button.dataset.lowBalanceToggle !== undefined) {
      editLowBalanceThresholds(button.dataset.lowBalanceToggle);
      return true;
    }
    if (button.dataset.lowBalanceSave !== undefined) {
      if (String(button.tagName || '').toUpperCase() !== 'BUTTON') return false;
      const form = button.closest?.('form[data-low-balance-save]');
      if (form) void saveLowBalanceThresholdForm(form);
      return true;
    }
    if (button.dataset.lowBalanceClose !== undefined) {
      state.lowBalanceEditingId = '';
      if (usageBody()?.querySelector?.('[data-usage-workbench]')) redrawUsageDetailOnly();
      else redrawUsageView();
      return true;
    }
    // 用量工作台：主从目录选择、单账号柱图选日、模型范围切换、手机抽屉与 429 预警跳转。
    if (button.dataset.usageMobileClose !== undefined) {
      closeUsageMobileDrawer();
      return true;
    }
    if (button.dataset.usageAlertJump !== undefined) {
      selectUsageWorkbenchItem(`account:${button.dataset.usageAlertJump || ''}`, {fromAlert: true});
      return true;
    }
    if (button.dataset.usageSelect !== undefined) {
      selectUsageWorkbenchItem(button.dataset.usageSelect || 'overview');
      return true;
    }
    if (button.dataset.usageAcctScope !== undefined) {
      selectUsageAccountScope(button.dataset.usageAcctScope || 'range');
      return true;
    }
    // 单卡刷新图标只查该引擎，走统一 POST /api/usage/quotas/refresh。
    if (button.dataset.quotaCardRefresh !== undefined) {
      const engine = button.dataset.quotaCardRefresh;
      if (!engine || button.disabled || isQuotaCardRefreshing(engine)) return true;
      void refreshEngineQuotaCard(engine, {
        account: button.dataset.quotaAccount || '',
        model: button.dataset.quotaModel || '',
      });
      return true;
    }
    if (button.dataset.usageRankTab !== undefined) {
      setUsageRankTab(button.dataset.usageRankTab);
      return true;
    }
    if (button.dataset.usageRankMore !== undefined) {
      toggleUsageRankMore(button.dataset.usageRankMore);
      return true;
    }
    // 加载该引擎下全部账号的容量与限额明细
    if (button.dataset.loadAcctQuotas) {
      if (typeof loadEngineAccountQuotas === "function") void loadEngineAccountQuotas(button.dataset.loadAcctQuotas, true);
      return true;
    }
    // 在配额卡片内直接切换当前使用的引擎账号
    if (button.dataset.usageSwitchAcct) {
      const acctId = button.dataset.usageSwitchAcct;
      const eng = button.dataset.engine;
      if (!eng || !acctId || button.disabled) return true;
      button.disabled = true;
      void (async () => {
        try {
          const switchModel = button.dataset.switchModel || "";
          const data = await apiFetch(`/api/engine-accounts/${encodeURIComponent(eng)}/switch`, {
            method: "POST",
            body: JSON.stringify({ account: acctId, main_engine: state.selectedEngine || "", ...(switchModel ? { model: switchModel } : {}) }),
          });
          if (data?.ok === false) {
            throw new Error(data?.detail || data?.error || data?.message || "切换账号失败");
          }
          const { gateway_bindings: bindings } = data || {};
          if (bindings) state.gatewayBindings = bindings;
          const cachedAccts = state.accountQuotas?.[eng]?.accounts;
          if (Array.isArray(cachedAccts)) {
            cachedAccts.forEach(a => { a.is_active = a.account_id === acctId; });
          }
          // 切换返回若携带偏好与绑定信息，一并透传给 accountChanged，避免整包丢失。
          // 无 group 包装时优先用响应本身的 items，再回落到本地账号组，保证兜底路径也能透传偏好。
          const baseGroup = data?.group || (Array.isArray(data?.items) ? data : engineGroup(eng));
          const groupPayload = {
            ...baseGroup,
            ...(data?.ui_prefs ? { ui_prefs: data.ui_prefs } : {}),
            ...(data?.default_account_meta ? { default_account_meta: data.default_account_meta } : {}),
            ...(data?.gateway_bindings ? { gateway_bindings: data.gateway_bindings } : {}),
          };
          if (typeof accountChanged === "function") {
            await accountChanged(eng, groupPayload, { syncSubagentFromSwitch: true });
          }
          redrawUsageView();
          showToast("已切换账号");
        } catch (error) {
          showToast(error?.message || "切换账号失败");
        } finally {
          button.disabled = false;
        }
      })();
      return true;
    }
    // 单账号详情在网格下方独立展开/收起：只改当前节点状态，避免整页重绘导致滚动跳动。
    if (button.dataset.acctToggle !== undefined) {
      state.usageExpandedAccts ||= {};
      const key = button.dataset.acctToggle;
      const expanded = !state.usageExpandedAccts[key];
      if (expanded) state.usageExpandedAccts[key] = true;
      else delete state.usageExpandedAccts[key];
      const card = button.closest('.multi-acct-inner');
      const item = card?.closest('.multi-acct-item');
      if (card) card.classList.toggle('is-expanded', expanded);
      if (item) item.classList.toggle('is-expanded', expanded);
      button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      // 详情与瓦片同级，按当前网格列数紧贴在所点账号所在排下方。
      const container = button.closest('.quota-card') || button.closest('.multi-acct-quotas');
      const grid = item?.parentElement;
      const detailId = button.getAttribute('aria-controls');
      const detail = (detailId && container?.querySelector('#' + CSS.escape(detailId)))
        || grid?.querySelector(':scope > [data-acct-detail-key="' + CSS.escape(key) + '"]');
      if (detail) detail.hidden = !expanded;
      if (grid?.classList.contains('multi-acct-grid')) syncMultiAcctGridOrder(grid);
      syncMultiAccountExpandAll(button.closest('.multi-acct-quotas'));
      return true;
    }
    // 整组账号统一展开/收起：按 data-expand-next 原地批量切换。
    if (button.dataset.acctExpandAll !== undefined) {
      state.usageExpandedAccts ||= {};
      const expand = button.dataset.expandNext === '1';
      const container = button.closest('.quota-card')?.querySelector('.multi-acct-quotas')
        || button.closest('.multi-acct-quotas');
      if (container) {
        container.querySelectorAll('[data-acct-card]').forEach((card) => {
          const key = card.dataset.acctCard;
          if (!key) return;
          if (expand) state.usageExpandedAccts[key] = true;
          else delete state.usageExpandedAccts[key];
          card.classList.toggle('is-expanded', expand);
          card.closest('.multi-acct-item')?.classList.toggle('is-expanded', expand);
          const toggle = card.querySelector('[data-acct-toggle]');
          if (toggle) toggle.setAttribute('aria-expanded', expand ? 'true' : 'false');
          const item = card.closest('.multi-acct-item');
          const grid = item?.parentElement;
          const detailId = toggle?.getAttribute('aria-controls');
          const detail = (detailId && container.querySelector('#' + CSS.escape(detailId)))
            || grid?.querySelector(':scope > [data-acct-detail-key="' + CSS.escape(key) + '"]');
          if (detail) detail.hidden = !expand;
        });
        const grid = container.querySelector(':scope > .multi-acct-grid');
        if (grid) syncMultiAcctGridOrder(grid);
      }
      button.dataset.expandNext = expand ? '0' : '1';
      button.textContent = expand ? '全部收起' : '全部展开';
      return true;
    }
    // 折叠/展开其余账号：原地替换子列表容器，保留页面滚动位置。
    if (button.dataset.acctShowMore !== undefined) {
      state.usageShowAllAccts ||= {};
      const engine = button.dataset.acctShowMore;
      const showNext = button.dataset.showNext === '1';
      if (showNext) state.usageShowAllAccts[engine] = true;
      else delete state.usageShowAllAccts[engine];
      if (button.closest?.('.usage-master-pane') || usageBody()?.querySelector?.('[data-usage-workbench]')) {
        redrawUsageWorkbench();
        return true;
      }
      const container = button.closest('.multi-acct-quotas');
      const parent = container?.parentElement;
      const quota = (state.usageCache?.quotas || []).find(row => row && row.engine === engine);
      if (container && quota) {
        container.outerHTML = renderMultiAccountQuotaSublist(quota);
        const newGrid = parent?.querySelector(':scope > [data-multi-acct-engine="' + CSS.escape(engine) + '"] > .multi-acct-grid');
        if (newGrid) syncMultiAcctGridOrder(newGrid);
      } else redrawUsageView();
      return true;
    }
    const {usageMetric,usageEngineFilter}=button.dataset;
    if(Object.hasOwn(usageMetrics,usageMetric))state.usageMetric=usageMetric;
    if(usageEngineFilter!==undefined) {
      state.usageEngineFilter=state.usageEngineFilter===usageEngineFilter?'':usageEngineFilter;
      // 消耗统计内点击服务行筛选时只刷新排行区，避免整页重绘闪烁。
      if (state.usageTab === 'analytics' && usageBody()?.querySelector?.('#usageScopeDetails')) {
        redrawUsageRanking();
        return true;
      }
    }
    redrawUsageView();
    syncMotionSliders();
    if(usageMetric) $('sheetBody').querySelector(`[data-usage-metric="${usageMetric}"]`)?.focus();
    return true;
  }

  // 渲染配额卡片内的分账号容量与限额子列表
  function hasRenderableCreditExpiries(card) {
    return (card?.credit_expiries || []).some(item => {
      const ms = quotaTimestamp(item?.expires_at_iso);
      return ms !== null && ms > Date.now() && Number(item?.remain) > 0;
    });
  }
  function nearestCreditExpiryMs(card) {
    const direct = quotaTimestamp(card?.nearest_expire_at_iso);
    if (direct !== null && direct > Date.now()) return direct;
    const stamps = (card?.credit_expiries || [])
      .map(item => quotaTimestamp(item?.expires_at_iso))
      .filter(ms => ms !== null && ms > Date.now());
    return stamps.length ? Math.min(...stamps) : null;
  }
  function renderNearestCreditExpiryNote(card) {
    if (hasRenderableCreditExpiries(card)) return '';
    const ms = nearestCreditExpiryMs(card);
    if (ms === null) return '';
    return `<div class="quota-note mono">最近到期：${escapeHtml(fmtCreditExpiry(ms))}</div>`;
  }
  // 积分分组：若窗口列表已包含同名分组则不再重复绘制。
  function renderCreditGroupsHtml(card) {
    const groups = Array.isArray(card?.credit_groups)
      ? card.credit_groups.filter(g => g && (g.name || g.label))
      : [];
    if (!groups.length) return '';
    const winLabels = new Set((Array.isArray(card?.windows) ? card.windows : [])
      .map(w => String(w?.label || '').trim()).filter(Boolean));
    const missing = groups.filter(g => {
      const name = String(g.label || g.name || '').trim();
      return name && !winLabels.has(name);
    });
    if (!missing.length) return '';
    return `<div class="credit-groups mono">${missing.map(g => {
      const name = escapeHtml(g.label || g.name || '积分分组');
      const remain = g.remain != null ? fmtCompactCredit(g.remain) : '—';
      const total = g.total != null ? fmtCompactCredit(g.total) : '';
      const pct = g.used_pct != null ? ` · 已用 ${Number(g.used_pct).toFixed(0)}%` : '';
      const exp = quotaTimestamp(g.expires_at_iso);
      const expTxt = exp !== null && exp > Date.now() ? ` · 到期 ${escapeHtml(fmtCreditExpiry(exp))}` : '';
      return `<div class="credit-group-row"><span>${name}</span><span>剩余 ${remain}${total ? ` / ${total}` : ''}${pct}${expTxt}</span></div>`;
    }).join('')}</div>`;
  }
  function renderCreditExpiries(card) {
    const batches = new Map();
    for (const item of card.credit_expiries || []) {
      const ms = quotaTimestamp(item.expires_at_iso);
      if (ms === null || ms <= Date.now() || !(Number(item.remain) > 0)) continue;
      const batch = batches.get(ms) || {amount:0, names:new Set()};
      batch.amount += Number(item.remain);
      batch.names.add(item.package || item.group || '积分包');
      batches.set(ms, batch);
    }
    const sorted = [...batches].sort(([a], [b]) => a-b);
    if (!sorted.length) return '';
    const amountText = amount => amount.toLocaleString('zh-CN', {maximumFractionDigits:2});
    const rows = sorted.map(([ms,b], i) =>
      `<div class="credit-expiry-row"><strong>${i ? '到期' : '最近到期'} · ${amountText(b.amount)} 积分</strong>
        <span>${escapeHtml(fmtCreditExpiry(ms))}</span><small>${escapeHtml([...b.names].join('、'))}</small></div>`);
    const rest = sorted.slice(1).reduce((sum, [,batch]) => sum + batch.amount, 0);
    const more = rows.length > 1 ? `<details class="credit-expiries-more"><summary>其余 ${rows.length-1} 笔到期明细（共 ${amountText(rest)} 积分）</summary>${rows.slice(1).join('')}</details>` : '';
    return `<div class="credit-expiries">${rows[0]}${more}</div>`;
  }

  function accountQuotaIssue(card) {
    if (card.error) return String(card.error);
    if (!card.logged_in || card.gateway_binding || ['pi'].includes(card.engine)) return '';
    if (card.stale || (!card.windows?.length && card.credits_total == null && card.credits == null))
      return card.note || '未取得有效额度';
    return '';
  }

  // ===== W7 额度页改版：剩余比例双口径配色、顶部总览、排序与预测辅助 =====
  function quotaClampPct(value, fallback = 0) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(100, Math.max(0, n));
  }
  function quotaWindowRemainingPct(win) {
    return Math.max(0, 100 - quotaClampPct(win?.used_pct, 0));
  }
  // 仅按月重置的积分与累计余额属于长周期；5h/日/周均按短周期阈值标黄。
  function isLongCycleQuotaWindow(win, credits = false) {
    if (credits) return true;
    if (classifyForecastWindow(win) === 'monthly') return true;
    const raw = `${String(win?.window || '')} ${String(win?.kind || '')} ${String(win?.label || '')}`;
    return /month|weekly|week|月度|每月|每周|按月|周限额|周额度|周配额|累计|(?:^|[\s_·-])(?:total|all)(?:$|[\s_·-])/i.test(raw);
  }
  // 短周期：剩余 <= 0% 红、< 20% 黄；长周期：<= 0% 红、<= 10% 仅提示低余量。
  function quotaRemainingTone(remainingPct, { longCycle = false, lowRemainingWarning = true } = {}) {
    const rem = Number(remainingPct);
    if (!Number.isFinite(rem)) return 'is-ok';
    if (rem <= 0) return 'is-err';
    if ((!longCycle && rem < 20) || (longCycle && lowRemainingWarning && rem <= 10)) return 'is-warn';
    return 'is-ok';
  }
  // 远端渠道额度按月重置或累计余额属于长周期，日/周/5h 才使用短周期黄色预警。
  function remoteQuotaIsLongCycle(rq) {
    const key = String(rq?.period_key || '').trim().toLowerCase();
    const label = String(rq?.period_label || '').trim();
    const longKeys = ['month', 'monthly', 'total', 'all', 'year', 'yearly'];
    if (longKeys.some(token => key === token || key.includes(token))) return true;
    return /累计|每月|按月|月度|年度|每年/.test(label);
  }
  function quotaWindowTone(win, credits = false) {
    return quotaRemainingTone(quotaWindowRemainingPct(win), { longCycle: isLongCycleQuotaWindow(win, credits), lowRemainingWarning: !credits });
  }
  function quotaCreditsRemainingPct(q) {
    const cap = parseQuotaNum(q?.credits_capacity);
    const avail = parseQuotaNum(q?.credits_total ?? q?.credits);
    if (cap !== null && cap > 0 && avail !== null) return quotaClampPct(avail * 100 / cap);
    if (q?.credits_used_pct != null) return Math.max(0, 100 - quotaClampPct(q.credits_used_pct));
    return null;
  }
  function formatRemainingPctText(rem) {
    const n = Number(rem);
    if (!Number.isFinite(n)) return '剩余 —';
    const clamped = quotaClampPct(n);
    const text = Number.isInteger(clamped) ? String(clamped) : clamped.toFixed(1);
    return `剩余 ${text}%`;
  }
  function formatRelativeMinutes(updatedAt) {
    const ms = quotaTimestamp(updatedAt);
    if (ms === null) return '更新时间未知';
    const mins = Math.floor(Math.max(0, Date.now() - ms) / 60000);
    return mins <= 0 ? '刚刚更新' : `${mins} 分钟前更新`;
  }
  function formatQuotaResetSummary(win, credits = false) {
    if (!credits) {
      const ms = quotaResetTimestamp(win);
      if (ms === null) return '';
      const clock = formatQuotaResetClock(ms);
      return clock ? `${formatQuotaResetCountdown(ms)} 后重置 · ${clock}` : '';
    }
    const compact = compactQuotaResetText(win, credits);
    if (compact?.text) return compact.text.replace(/\s*后刷新$/, ' 后重置');
    const full = String(fmtResetTime(win, credits) || '').trim();
    if (!full || full.includes('暂未提供')) return '重置时间未知';
    return full.replace(/^(?:下次刷新|上次记录的刷新时间)[:：]\s*/, '重置 ')
      .replace(/（本地时间）|\(本地时间\)/g, '')
      .replace(/\s*·\s*积分到期[:：].*$/, '').trim();
  }
  function quotaAccountDisplayName(engine, acct) {
    if (!acct) return '';
    if (typeof accountName === 'function') {
      try {
        const live = accountName(engine, acct.account_id);
        if (live) return String(live);
      } catch (_) {}
    }
    return String(acct.account_label || acct.account || acct.account_id || '').trim();
  }
  function quotaCardOverviewAccount(q, list = []) {
    if (!q) return '';
    if (Array.isArray(list) && list.length > 1) {
      const active = list.find(a => a && a.is_active) || list.find(a => a && a.account_id === q.active_account_id);
      return quotaAccountDisplayName(q.engine, active) || q.active_account_label || q.account || '当前账号';
    }
    return q.account_label || q.account || q.active_account_label || '默认账号';
  }
  function quotaTightestWindowSnapshot(q, list = []) {
    const multi = Array.isArray(list) && list.length > 1;
    const source = multi
      ? (list.find(a => a && a.is_active) || list.find(a => a && a.account_id === q?.active_account_id) || {})
      : (q || {});
    const engine = q?.engine || '';
    const creditsMode = source.display_mode === 'credits' || q?.display_mode === 'credits'
      || source.credits_total != null || q?.credits_total != null;
    const wins = normalizeQuotaWindows(engine, Array.isArray(source.windows) ? source.windows : (Array.isArray(q?.windows) ? q.windows : []));
    let best = null;
    for (const win of wins) {
      if (!win || win.used_pct == null) continue;
      const remainingPct = quotaWindowRemainingPct(win);
      const longCycle = isLongCycleQuotaWindow(win, creditsMode);
      const candidate = {
        remainingPct,
        tone: quotaRemainingTone(remainingPct, { longCycle }),
        resetWin: win,
        credits: creditsMode,
        label: win.label || win.window || '',
      };
      if (!best || candidate.remainingPct < best.remainingPct) best = candidate;
    }
    if (!best && creditsMode) {
      const remainingPct = quotaCreditsRemainingPct(source);
      if (remainingPct != null) {
        best = {
          remainingPct,
          tone: quotaRemainingTone(remainingPct, { longCycle: true, lowRemainingWarning: false }),
          resetWin: source,
          credits: true,
          label: '积分余额',
        };
      }
    }
    return best;
  }
  function quotaEngineLastUsedMs(q, data = state.usageCache) {
    const direct = quotaTimestamp(q?.last_used_at ?? q?.lastUsedAt ?? q?.last_used);
    if (direct !== null) return direct;
    const engine = String(q?.engine || '').trim();
    const family = uiWorkbuddyFamily(engine) ? new Set(['workbuddy', 'workbuddy_intl']) : new Set([engine]);
    for (const map of [state.engineLastUsedAt, state.engineLastUsed, state.engineLastUsedAtMs, state.uiPrefs?.engine_last_used_at]) {
      if (!map || typeof map !== 'object') continue;
      for (const id of family) {
        const ms = quotaTimestamp(map[id]);
        if (ms !== null) return ms;
      }
    }
    let max = 0;
    for (const an of [currentUsageAnalytics(data), data?.analytics, data?.usage]) {
      if (!an || typeof an !== 'object') continue;
      for (const key of ['by_engine', 'by_account']) {
        for (const row of Array.isArray(an[key]) ? an[key] : []) {
          if (!row || !family.has(String(row.engine || ''))) continue;
          const ms = quotaTimestamp(row.last_used_at ?? row.last_used ?? row.last_active_at);
          if (ms !== null && ms > max) max = ms;
        }
      }
    }
    return max;
  }
  function recentDailyUsageAverage(data, field = 'tokens') {
    const an = currentUsageAnalytics(data);
    const daily = Array.isArray(an?.daily) ? an.daily.slice(-7) : [];
    if (!daily.length) return 0;
    const sum = daily.reduce((total, day) => total + positive(day?.[field]), 0);
    return sum / daily.length;
  }
  function estimateRemainingDays(q, data = state.usageCache) {
    const rows = forecastsForQuota(q, data).filter(row => row && positive(row.est_remaining_tokens) > 0);
    const remainingTokens = rows.reduce((sum, row) => sum + positive(row.est_remaining_tokens), 0);
    const avgTokens = recentDailyUsageAverage(data, 'tokens');
    if (remainingTokens > 0 && avgTokens > 0) return Math.max(0, Math.min(7, remainingTokens / avgTokens));
    const wins = Array.isArray(q?.windows) ? q.windows : [];
    for (const win of wins) {
      const used = quotaClampPct(win?.used_pct, 0);
      const resetMs = quotaTimestamp(win?.reset_at_iso ?? win?.reset_at);
      if (!(used > 0) || resetMs === null) continue;
      const kind = classifyForecastWindow(win);
      const periodDays = kind === '5h' ? 5 / 24 : kind === 'weekly' ? 7 : kind === 'monthly' ? 30 : 0;
      if (!periodDays) continue;
      const remainDays = Math.max(0, (resetMs - Date.now()) / 86400000);
      const elapsedDays = Math.max(0.05, periodDays - remainDays);
      const rate = used / elapsedDays;
      if (rate > 0) return Math.max(0, Math.min(7, (100 - used) / rate));
    }
    return null;
  }
  function usageForecastSentence(q, data = state.usageCache) {
    const days = estimateRemainingDays(q, data);
    const shown = days != null && Number.isFinite(days)
      ? String(Math.max(0, Math.round(days * 10) / 10))
      : '7';
    return `按近 7 天速度，本周约还能用 ${shown} 天`;
  }
  function renderUsageOverviewBar(quotas, data = state.usageCache) {
    const list = (quotas || []).filter(Boolean);
    if (!list.length) return '';
    const rows = list.map(q => {
      const multi = resolveMultiAccountList(q);
      const acctLabel = quotaCardOverviewAccount(q, multi.list);
      const snap = quotaTightestWindowSnapshot(q, multi.list);
      const remainTxt = snap ? formatRemainingPctText(snap.remainingPct) : '剩余 —';
      const tone = snap?.tone || 'is-ok';
      const resetTxt = snap?.resetWin ? formatQuotaResetSummary(snap.resetWin, snap.credits) : '';
      const updatedTxt = formatRelativeMinutes(q.updated_at ?? q.updatedAt ?? q.last_updated_at);
      return `<div class="usage-overview-row" data-overview-engine="${escapeHtml(q.engine)}">
        <span class="usage-overview-engine"><span class="provider-dot">${iconForEngine(q.engine)}</span><strong>${escapeHtml(cleanEngineTitle(q.engine))}</strong></span>
        <span class="usage-overview-acct mono" title="${escapeHtml(acctLabel || '当前账号')}">${escapeHtml(acctLabel || '当前账号')}</span>
        <span class="usage-overview-remain mono ${tone}">${escapeHtml(remainTxt)}</span>
        <span class="usage-overview-reset mono">${escapeHtml(resetTxt)}</span>
        <span class="usage-overview-updated mono">${escapeHtml(updatedTxt)}</span>
      </div>`;
    }).join('');
    return `<section class="usage-overview-bar" aria-label="额度总览">${rows}</section>`;
  }

  function quotaRefreshIconSvg(spinning = false) {
    return `<svg class="usage-refresh-ico${spinning ? ' is-spinning' : ''}" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M13.5 6.5A5.5 5.5 0 1 0 13 11"/><path d="M13.5 2.5v4h-4"/></svg>`;
  }

  // 完成态 SVG 也由共享反馈生成，调用方只保留兼容函数名。
  function quotaRefreshDoneIconSvg() {
    const feedback = globalThis.IconButtonFeedback;
    if (!feedback || typeof document === 'undefined') return '';
    const probe = document.createElement('button');
    probe.innerHTML = quotaRefreshIconSvg();
    feedback.setDone(probe, {duration: 0});
    const html = probe.innerHTML;
    feedback.restore(probe);
    return html;
  }

  // 判定是否为固定尺寸纯图标按钮，禁止被状态切换逻辑塞入文字导致折行裁切。
  function isIconOnlyRefreshButton(btn) {
    if (!btn) return false;
    return btn.dataset?.iconOnly === '1'
      || btn.getAttribute?.('data-icon-only') === '1'
      || Boolean(btn.classList?.contains?.('usage-icon-btn'))
      || Boolean(btn.classList?.contains?.('mcb-icon-btn'));
  }

  function applyQuotaRefreshButtonContent(btn, label, busy, done = false) {
    if (!btn) return;
    if (isIconOnlyRefreshButton(btn)) {
      const feedback = globalThis.IconButtonFeedback;
      if (!feedback) return;
      if (btn.dataset && !btn.dataset.iconIdleTitle) {
        btn.dataset.iconIdleTitle = btn.getAttribute?.('title') || btn.getAttribute?.('aria-label') || '刷新';
      }
      const idleTip = btn.dataset?.iconIdleTitle || btn.getAttribute?.('title') || '刷新';
      const key = quotaRefreshFeedbackKey(btn);
      if (busy) {
        // 首帧 busy HTML 自带 disabled/转圈，先还原成本按钮的空闲基线再交给共享组件记住。
        if (btn.getAttribute?.('aria-busy') === 'true') {
          btn.disabled = false;
          btn.innerHTML = quotaRefreshIconSvg();
        }
        feedback.setBusy(btn, {key, idleTitle: idleTip, idleHtml: quotaRefreshIconSvg()});
      }
      else if (done && key && feedback.sync(btn, key, {idleTitle: idleTip, idleHtml: quotaRefreshIconSvg()})) return;
      else if (done) feedback.setDone(btn, {key, idleTitle: idleTip, idleHtml: quotaRefreshIconSvg()});
      else feedback.restore(btn);
      return;
    }
    const refreshLabel = /^↻\s*刷新/.test(String(label || ''));
    if (busy) {
      if (typeof btn.querySelector === 'function' && 'innerHTML' in btn) {
        btn.innerHTML = quotaRefreshIconSvg(true) + '<span class="quota-refresh-label">刷新中…</span>';
      } else btn.textContent = '刷新中…';
    } else if (refreshLabel && typeof btn.querySelector === 'function' && 'innerHTML' in btn) {
      btn.innerHTML = quotaRefreshIconSvg() + `<span class="quota-refresh-label">${escapeHtml(String(label).replace(/^↻\s*/, ''))}</span>`;
    } else btn.textContent = String(label || '');
  }
  if (typeof window !== 'undefined') window.applyQuotaRefreshButtonContent = applyQuotaRefreshButtonContent;

  function accountQuotaButton(engine, label, management = false) {
    const normalizedEngine = String(engine || '').trim();
    const busy = Boolean(state.acctQuotaLoading[normalizedEngine]?.force)
      || (!management && isQuotaCardRefreshing(normalizedEngine));
    const attr = management
      ? 'data-account-action="refresh-quotas"'
      : `data-load-acct-quotas="${escapeHtml(normalizedEngine)}" data-quota-card-refresh="${escapeHtml(normalizedEngine)}"`;
    const refreshLabel = /^↻\s*刷新/.test(label);
    const content = busy
      ? quotaRefreshIconSvg(true) + '<span class="quota-refresh-label">刷新中…</span>'
      : (refreshLabel
        ? quotaRefreshIconSvg() + `<span class="quota-refresh-label">${escapeHtml(String(label).replace(/^↻\s*/, ''))}</span>`
        : escapeHtml(label));
    const styleAttr = management && refreshLabel ? ' style="width:auto;min-width:110px;height:28px;padding:0 10px"' : '';
    return `<button type="button" class="soft-btn is-sm is-ghost${refreshLabel ? ' quota-card-refresh-btn' : ''}${busy ? ' is-busy' : ''}" ${attr} data-quota-label="${escapeHtml(label)}"${styleAttr}${busy ? ' disabled aria-busy="true"' : ''}>${content}</button>`;
  }

  function mergeAccountQuotaCard(card, accounts) {
    const active = accounts.find(a => a.is_active);
    if (active) {
      const {account_id, account_label, is_active, gateway_binding, ...quota} = active;
      const cooldowns = Array.isArray(active.cooldowns)
        ? active.cooldowns
        : (Array.isArray(card.cooldowns) ? card.cooldowns : []);
      const tokenUsage = Object.prototype.hasOwnProperty.call(active, 'token_usage')
        ? active.token_usage
        : (card.token_usage ?? null);
      const rateLimited = typeof active.rate_limited === 'boolean'
        ? active.rate_limited
        : Boolean(card.rate_limited);
      Object.assign(card, quota, {
        active_account_id: account_id,
        active_account_label: account_label,
        token_usage: tokenUsage,
        cooldowns,
        rate_limited: rateLimited,
      });
    }
    if (!Array.isArray(card.cooldowns)) card.cooldowns = [];
    if (typeof card.rate_limited !== 'boolean') card.rate_limited = Boolean(card.rate_limited);
    if (card.token_usage === undefined) card.token_usage = null;
    Object.assign(card, {accounts_quotas:accounts, account_count:accounts.length});
  }

  // 多账号默认优先保留当前、异常/限流/冷却与待签到账号，其余收进「全部账号（N）」折叠区。
  function isPriorityMultiAccount(acct) {
    if (!acct) return false;
    if (acct.is_active) return true;
    if (accountQuotaIssue(acct)) return true;
    if (isAccountRateLimited(acct)) return true;
    if (acct.checkin && acct.checkin.active !== false) {
      if (acct.checkin.today_checked_in === false || acct.checkin.paused_reason) return true;
    }
    return false;
  }
  // 多账号列表：默认仅展示当前活跃、异常/限流/冷却与待签到账号，其余正常账号收进「全部账号（N）」折叠区。
  function selectMultiAccountVisibility(list, showAll) {
    const all = Array.isArray(list) ? list : [];
    if (all.length <= 2) return { visible: all, hiddenCount: 0, folded: false };
    const keep = all.filter(isPriorityMultiAccount);
    if (!keep.length && all.length) keep.push(all[0]);
    const hiddenCount = all.length - keep.length;
    if (!hiddenCount) return { visible: all, hiddenCount: 0, folded: false };
    return { visible: showAll ? all : keep, hiddenCount, folded: true };
  }

  // 统一解析多账号列表来源：优先使用单卡拉取的最新缓存，其次回退汇总响应。
  function resolveMultiAccountList(q) {
    if (!q || q.is_custom || !state.engineAccounts) return { list: [], totalCount: 0, isMulti: false };
    const cached = state.accountQuotas?.[q.engine]?.accounts;
    const list = Array.isArray(cached) && cached.length
      ? cached
      : (Array.isArray(q.accounts_quotas) ? q.accounts_quotas : []);
    const totalCount = Math.max(
      engineGroup(q.engine).items?.length || 0,
      Number(q.account_count || 0),
      list.length
    );
    return { list, totalCount, isMulti: list.length > 1 };
  }

  // 复用原 AGY 卡片内的窗口格式化逻辑，供紧凑胶囊与详情区共用。
  function normalizeQuotaWindows(engine, wins) {
    if (engine !== 'agy' || !Array.isArray(wins)) return wins;
    return wins.map((w) => {
      const title = { '5h': '5 小时', weekly: '周额度' }[w.window];
      if (!title) return w;
      const group = String(w.label || '')
        .replace(/(?:^|\s)(?:5h|weekly)$/i, '')
        .replace(/[·•]\s*$/, '')
        .trim();
      const cleanGroup = group.replace(/\s*[·•]\s*[·•]\s*/g, ' · ');
      return { ...w, label: cleanGroup ? `${cleanGroup} · ${title}` : title };
    }).sort((a, b) => Number(b.window === '5h') - Number(a.window === '5h'));
  }

  // 安全解析积分数字，支持带千分位逗号的字符串；失败时返回 null。
  function parseQuotaNum(val) {
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    if (typeof val !== 'string') return null;
    const cleaned = val.replace(/,/g, '').trim();
    if (!cleaned) return null;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : null;
  }

  // 积分数字紧凑格式化：整数不带小数，小数最多保留 2 位。
  function fmtCompactCredit(val) {
    const num = parseQuotaNum(val);
    if (num === null) return '—';
    return num.toLocaleString('zh-CN', {
      minimumFractionDigits: 0,
      maximumFractionDigits: Number.isInteger(num) ? 0 : 2,
    });
  }

  // 焦点视图专用积分/余额格式化：>=100 取整带千分位（绝不显示 6,904.11），<100 至多 1 位小数。
  function fmtFocusCredit(n) {
    const num = parseQuotaNum(n);
    if (num === null) return '—';
    if (Math.abs(num) >= 100) return Math.round(num).toLocaleString('zh-CN', {maximumFractionDigits: 0});
    return num.toLocaleString('zh-CN', {minimumFractionDigits: 0, maximumFractionDigits: 1});
  }
  // 焦点视图百分比：>=10 或整数时不显示多余 .0，避免 100.0% 这类噪音。
  function fmtFocusPct(p) {
    const num = Number(p);
    if (!Number.isFinite(num)) return '—';
    const clamped = Math.max(0, Math.min(100, num));
    if (Number.isInteger(clamped) || clamped >= 10) return String(Math.round(clamped));
    return clamped.toFixed(1);
  }

  // 统一限流判定：账号自身标记、账号冷却列表与额外收集到的活动冷却任一命中即视为 429 限流。
  function isAccountRateLimited(acct, extraCooldowns = null) {
    if (acct && typeof acct === 'object') {
      if (acct.rate_limited === true) return true;
      if (Array.isArray(acct.cooldowns) && acct.cooldowns.some(Boolean)) return true;
    }
    if (Array.isArray(extraCooldowns) && extraCooldowns.some(Boolean)) return true;
    return false;
  }
  // ===== 双层冷却判定（整号受限 / 仅部分模型 429）=====
  // 冷却作用域：优先显式 scope；缺省时仅在无模型且桶为空/all 时视为整号，其余按模型桶处理。
  function getCooldownScope(cd) {
    if (!cd || typeof cd !== 'object') return 'model';
    const scope = String(cd.scope ?? '').trim().toLowerCase();
    if (scope === 'account' || scope === 'model' || scope === 'credits') return scope;
    const bucket = String(cd.bucket ?? '').trim().toLowerCase();
    // 兼容 '__credits__' 桶：WorkBuddy 积分耗尽冷却按 credits 作用域处理，不参与 429 判定。
    if (bucket === '__credits__') return 'credits';
    const model = String(cd.model ?? '').trim();
    // 过渡期缺省 scope 的积分耗尽短冷却按 reason 识别为 credits 作用域，避免误判为整号 429。
    if (String(cd.kind ?? '') !== 'rate_limit'
      && /credits?\s+exhausted|purchase\s+add-on\s+packs|积分(?:已)?(?:用尽|耗尽)/i.test(String(cd.reason ?? ''))) {
      return 'credits';
    }
    if ((!bucket || bucket === 'all') && !model) return 'account';
    return 'model';
  }
  // 旧版前端伪造的 {model:'当前账号'} 占位冷却（无真实恢复时间/桶信息），统一剔除。
  function isPlaceholderCooldown(cd) {
    if (!cd || typeof cd !== 'object') return true;
    if (String(cd.model ?? '').trim() !== '当前账号') return false;
    if (String(cd.scope ?? '').trim()) return false;
    if (cd.bucket && String(cd.bucket).trim() !== 'all') return false;
    return cd.until == null && cd.until_iso == null && cd.until_cn == null && cd.remaining_sec == null;
  }
  function cooldownRemainingSeconds(cd) {
    const raw = Number(cd?.remaining_sec);
    if (Number.isFinite(raw)) return raw;
    const ms = quotaTimestamp(cd?.until ?? cd?.until_iso);
    return ms === null ? Infinity : Math.max(0, (ms - Date.now()) / 1000);
  }
  // 冷却对应的模型展示名：优先真实模型名，其次模型组桶名；整号桶返回空串。
  function cooldownModelDisplayName(cd) {
    if (!cd || typeof cd !== 'object' || getCooldownScope(cd) === 'account') return '';
    const raw = String(cd.model || '').trim();
    const bucket = String(cd.bucket || '').trim();
    const key = raw || (bucket && bucket.toLowerCase() !== 'all' ? bucket : '');
    if (!key) return '';
    return formatFriendlyModelName(key);
  }
  function cooldownModelShortName(cd, maxLen = 10) {
    const full = cooldownModelDisplayName(cd);
    if (!full) return '';
    return full.length > maxLen ? `${full.slice(0, Math.max(1, maxLen - 1))}…` : full;
  }
  // 账号级冷却汇总：合并去重真实冷却，拆分整号受限与仅部分模型 429，不把单模型 429 算作整号不可用。
  function getAccountCooldownState(acct, extraCooldowns = null) {
    const merged = [];
    const seen = new Set();
    const push = cd => {
      if (!cd || typeof cd !== 'object' || isPlaceholderCooldown(cd)) return;
      // WorkBuddy 积分耗尽（scope=credits）属于余额用尽而非 429 频控冷却，不混入 429 判定。
      if (getCooldownScope(cd) === 'credits' || String(cd.kind || '') === 'credits_exhausted') return;
      const key = `${getCooldownScope(cd)}|${cd.model || ''}|${cd.bucket || ''}|${cd.until_iso || cd.until || ''}|${cd.reason || ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(cd);
    };
    if (Array.isArray(acct?.cooldowns)) for (const cd of acct.cooldowns) push(cd);
    if (Array.isArray(extraCooldowns)) for (const cd of extraCooldowns) push(cd);
    const cooldowns = merged.slice().sort((a, b) => cooldownRemainingSeconds(a) - cooldownRemainingSeconds(b));
    const accountCds = cooldowns.filter(cd => getCooldownScope(cd) === 'account');
    const modelCds = cooldowns.filter(cd => getCooldownScope(cd) === 'model');
    let accountLimited = accountCds.length > 0 || acct?.account_rate_limited === true;
    let partialLimited = false;
    if (!accountLimited) {
      if (!cooldowns.length && acct?.rate_limited === true && acct?.partial_rate_limited !== true) {
        // 兼容旧数据：无冷却明细、仅下发 rate_limited=true 且未声明 partial 时按整号受限兜底。
        accountLimited = true;
      } else if (modelCds.length > 0 || acct?.partial_rate_limited === true) {
        partialLimited = true;
      }
    }
    const modelKeys = [];
    const models = [];
    const modelTitles = [];
    const seenModel = new Set();
    for (const cd of modelCds) {
      const raw = String(cd.model || cd.bucket || '').trim();
      const rawKey = raw.toLowerCase();
      if (rawKey && !seenModel.has(`raw:${rawKey}`)) {
        seenModel.add(`raw:${rawKey}`);
        modelKeys.push(raw);
      }
      const full = cooldownModelDisplayName(cd) || raw;
      if (full && !seenModel.has(`name:${full.toLowerCase()}`)) {
        seenModel.add(`name:${full.toLowerCase()}`);
        modelTitles.push(full);
        const short = cooldownModelShortName(cd);
        if (short) models.push(short);
      }
    }
    const primary = accountCds[0] || cooldowns[0] || null;
    return {
      cooldowns,
      accountLimited,
      partialLimited,
      anyLimited: accountLimited || partialLimited,
      models,
      modelTitles,
      modelKeys,
      primary,
    };
  }
  // 部分模型 429 的脚注提示：仅作温和琥珀提示，不把整张配额卡或窗口标红。
  function partialCooldownHintText(cdState, { exhausted = false } = {}) {
    if (!cdState || cdState.accountLimited || !cdState.partialLimited) return null;
    const fullNames = (cdState.modelTitles || []).filter(Boolean);
    const rawKeys = (cdState.modelKeys || []).filter(Boolean);
    const label = fullNames.join('、') || rawKeys.join('、') || '部分模型';
    const remain = cdState.primary ? cooldownRemainingText(cdState.primary) : '';
    return {
      text: `部分模型 429：${label}${remain ? ` · ${remain}` : ''}${exhausted ? '' : ' · 其余可用'}`,
      title: `部分模型 429：${label}${remain ? ` · ${remain}` : ''} · 仅下列模型限流，其余/付费模型仍可用`,
    };
  }
  // 跨模块只读复用入口：统一双层冷却判定，保留既有渲染入口兼容。
  if (typeof window !== 'undefined') {
    window.__tailaiGetCooldownScope = getCooldownScope;
    window.__tailaiGetAccountCooldownState = getAccountCooldownState;
  }
  // 账号健康分档判定：返回 {tier:'is-critical'|'is-partial'|'is-active'|'is-idle', remPct, snap, cooldown, exhausted}
  // 1 档 is-critical：整号 429 或 任意核心窗口余量 <= 10%/已耗尽。
  // 1.5 档 is-partial：仅部分模型 429 且余量健康，温和琥珀提示，进度条保持正常健康色。
  // 2 档 is-active：未触发 1 档但当前使用/子代理/今日有消耗/低余量(<=35%)/待签或临期积分。
  // 3 档 is-idle：未限流、余量充裕(>35%)、非当前/子代理、今日消耗为 0、无待签。
  function classifyAccountTier(engine, q, acct, snap, todayTokens, isSubagent = false, extraCooldowns = null) {
    const cdState = getAccountCooldownState(acct, extraCooldowns);
    const rateLimited = cdState.anyLimited;
    const cooldown = cdState.primary;
    const remPct = snap?.pct == null ? null : Math.max(0, Math.min(100, snap.pct));
    const exhausted = typeof snap?.exhausted === 'boolean' ? snap.exhausted : remPct !== null && remPct <= 10;
    const remainText = cooldown ? cooldownRemainingText(cooldown) : '';
    if (cdState.accountLimited || exhausted) {
      return {tier: 'is-critical', remPct, snap, cooldown, exhausted, rateLimited, accountLimited: cdState.accountLimited, partialLimited: cdState.partialLimited, cdState, remainText};
    }
    if (cdState.partialLimited) {
      return {tier: 'is-partial', remPct, snap, cooldown, exhausted: false, rateLimited: true, accountLimited: false, partialLimited: true, cdState, remainText};
    }
    const checkin = acct?.checkin || (q?.checkin && acct?.is_active ? q.checkin : null);
    const pendingClaim = checkin && uiCheckinSupported(engine) && checkin.active !== false && !checkin.today_checked_in;
    const lowRem = remPct !== null && remPct <= 35;
    const active = Boolean(acct?.is_active);
    const hasToday = todayTokens > 0;
    if (active || isSubagent || hasToday || lowRem || pendingClaim) {
      return {tier: 'is-active', remPct, snap, cooldown: null, exhausted: false, rateLimited: false, accountLimited: false, partialLimited: false, cdState, pendingClaim};
    }
    return {tier: 'is-idle', remPct, snap, cooldown: null, exhausted: false, rateLimited: false, accountLimited: false, partialLimited: false, cdState, pendingClaim: false};
  }

  // 将窗口标签精炼为短标签，例如 "Gemini · 5 小时" -> "Gem 5h"。
  function shortQuotaWindowLabel(engine, win, opts = {}) {
    const label = String(win?.label || '').trim();
    const kind = String(win?.window || '').trim().toLowerCase();
    const parts = label.match(/^(.+?)\s*[·•]\s*(.+)$/);
    const group = parts?.[1]?.trim() || '';
    const periodLabel = parts?.[2]?.trim() || label;
    let period = '';
    if (kind === '5h' || /5\s*(?:h|小时)/i.test(periodLabel)) period = '5h';
    else if (kind === 'weekly' || /weekly|7\s*(?:d|天)|周/i.test(periodLabel)) period = '周';
    else if (kind === 'monthly' || /monthly|月度|月限额|月额度|月配额/i.test(periodLabel)) period = '月';
    let prefix = '';
    if (!opts.stripGroupPrefix) {
      if (/gemini/i.test(group || label)) prefix = 'Gem';
      else if (/claude|gpt/i.test(group || label)) prefix = 'Cld';
      else if (/^standard$/i.test(group)) prefix = 'Std';
      else if (/^core$/i.test(group)) prefix = 'Core';
      else if (group) prefix = group;
    }
    if (!period) period = opts.stripGroupPrefix ? (periodLabel || '额度') : label || '额度';
    return prefix ? `${prefix} ${period}` : period;
  }

  // 单账号瓦片与多账号摘要共用胶囊结构、阈值配色和悬浮说明。
  function renderCompactWindowPills(engine, wins, { stripGroupPrefix = false } = {}) {
    if (!Array.isArray(wins) || wins.length === 0) return '';
    return wins.map((w) => {
      const used = Math.min(100, Math.max(0, Number(w.used_pct || 0)));
      const remNum = Math.max(0, 100 - used);
      const remStr = Number.isInteger(remNum) ? String(remNum) : remNum.toFixed(1);
      const usedStr = Number.isInteger(used) ? String(used) : used.toFixed(1);
      const tone = quotaWindowTone(w);
      const label = w.label || w.window || '额度';
      const short = shortQuotaWindowLabel(engine, w, { stripGroupPrefix });
      return `<span class="multi-acct-win-pill mono ${tone}" aria-label="${escapeHtml(`${short} 剩余 ${remStr}%`)}" title="${escapeHtml(`${label} · 剩余 ${remStr}%（已用 ${usedStr}%）`)}"><em>${escapeHtml(short)}</em><b>${remStr}%</b></span>`;
    }).join('');
  }

  function renderSingleAccountCompactWindows(q, wins) {
    if (!Array.isArray(wins) || wins.length === 0) return '';
    state.usageExpandedAccts ||= {};
    const groups = compactQuotaWindowGroups(wins);
    const entries = groups
      ? groups.map(group => ({ key: `${q.engine}:window:${group.name}`, label: group.name, items: group.items }))
      : [{ key: `${q.engine}:windows`, label: '实时额度', items: wins }];
    const gridId = `multi-acct-grid-${q.engine}-single`;
    const itemsHtml = entries.map((entry) => {
      const expanded = Boolean(state.usageExpandedAccts[entry.key]);
      const detailId = `multi-acct-detail-${q.engine}-single-${String(entry.label).replace(/[^A-Za-z0-9_-]/g, '_')}`;
      const metrics = renderCompactWindowPills(q.engine, entry.items, { stripGroupPrefix: Boolean(groups) });
      return `
        <div class="multi-acct-item${expanded ? ' is-expanded' : ''}">
          <div class="multi-acct-inner${expanded ? ' is-expanded' : ''}" data-acct-card="${escapeHtml(entry.key)}">
            <div class="multi-acct-row">
              <button type="button" class="multi-acct-toggle" data-acct-toggle="${escapeHtml(entry.key)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${escapeHtml(detailId)}">
                <span class="multi-acct-caret" aria-hidden="true">▸</span>
                <span class="multi-acct-ident"><strong class="multi-acct-name">${escapeHtml(entry.label)}</strong></span>
                <span class="multi-acct-metrics">${metrics}</span>
              </button>
            </div>
          </div>
        </div>
        <div class="multi-acct-detail" id="${escapeHtml(detailId)}" data-acct-detail-key="${escapeHtml(entry.key)}"${expanded ? '' : ' hidden'}>${renderQuotaWindowsHtml(entry.items)}</div>`;
    }).join('');
    if (typeof requestAnimationFrame === 'function' && typeof document !== 'undefined' && document.getElementById) {
      requestAnimationFrame(() => {
        const grid = document.getElementById(gridId);
        if (grid) syncMultiAcctGridOrder(grid);
      });
    }
    return `<div class="multi-acct-quotas" data-compact-window-groups="${escapeHtml(q.engine)}"><div class="multi-acct-grid ${groups ? 'is-cols-2' : 'is-cols-1'}" id="${escapeHtml(gridId)}">${itemsHtml}</div></div>`;
  }

  // 账号紧凑摘要：积分制展示可用积分胶囊，窗口制展示各窗口剩余百分比胶囊。
  // showPlanTag 仅在多账号套餐不一致时开启，避免相同套餐标签重复刷屏。
  function wbSiteLabel(site) {
    return site === 'International' ? '国际站' : (site === 'China' ? '中国站' : '');
  }
  function isWorkbuddyNativeCredits(engine, acct, snap = null) {
    if (!uiWorkbuddyFamily(engine) || !acct || snap?.provider) return false;
    if (isWorkbuddyIntlFree(engine, acct)) return false;
    const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
    return avail !== null || snap?.label === '可用积分';
  }
  function isWorkbuddyIntlFree(engine, acct) {
    if (!uiWorkbuddyFamily(engine) || !acct) return false;
    // 积分模式（含国际站默认 credits）一律不按周期额度处理。
    if (acct.display_mode === 'credits' || acct.billing_mode === 'credits' || acct.quota_mode === 'credits'
      || acct.credits_total != null) return false;
    if (acct.display_mode === 'free_quota' || acct.billing_mode === 'free_quota' || acct.quota_mode === 'free_quota') return true;
    if (acct.credits != null || acct.credits_capacity != null) return false;
    // 仅明确含 free_quota 字段/窗口且无积分总量时回退周期额度。
    const hasFreeQuotaField = acct.free_quota != null
      || acct.quota_known === true
      || acct.limit_total != null || acct.limit_used != null || acct.limit_remaining != null
      || (Array.isArray(acct.windows) && acct.windows.some(w => w && (w.kind === 'free_quota' || w.window === 'free_quota')));
    return hasFreeQuotaField;
  }
  function freeQuotaNumbers(acct) {
    const win = Array.isArray(acct?.windows)
      ? acct.windows.find(w => w && (w.kind === 'free_quota' || w.total != null || w.remaining != null || w.used_pct != null))
      : null;
    const total = parseQuotaNum(acct?.limit_total ?? win?.total ?? acct?.free_quota?.total);
    const used = parseQuotaNum(acct?.limit_used ?? win?.used ?? acct?.free_quota?.used);
    const remain = parseQuotaNum(acct?.limit_remaining ?? win?.remaining ?? acct?.free_quota?.remaining);
    let pct = parseQuotaNum(acct?.limit_used_pct ?? win?.used_pct ?? acct?.free_quota?.used_pct ?? acct?.used_pct);
    if (pct == null && total != null && total > 0 && used != null) pct = used * 100 / total;
    if (pct == null && total != null && total > 0 && remain != null) pct = (total - remain) * 100 / total;
    let resolvedTotal = total;
    if (pct == null && total == null && used != null && remain != null && used + remain > 0) {
      resolvedTotal = used + remain;
      pct = used * 100 / resolvedTotal;
    }
    return {
      total: resolvedTotal,
      used,
      remain,
      // 无法确认总容量或百分比时保持 null，绝不伪造 0%。
      pct: pct == null ? null : Math.min(100, Math.max(0, pct)),
    };
  }
  function validFreeQuotaWindows(acct) {
    return Array.isArray(acct?.windows) && acct.windows.some(w => w && (
      w.total != null || w.remaining != null || w.used_pct != null
    ));
  }
  // 国际站周期额度已知判定：需有可确认的容量、剩余、百分比或有效窗口，孤立已用量按未知降级。
  function isWorkbuddyFreeQuotaKnown(acct) {
    if (!acct || acct.quota_known === false || acct.status === 'unknown') return false;
    const nums = freeQuotaNumbers(acct);
    return nums.total != null || nums.remain != null || nums.pct != null || validFreeQuotaWindows(acct);
  }
  function renderCompactAccountMetrics(engine, acct, showPlanTag = false) {
    if (!acct || !acct.logged_in) {
      return '<span class="multi-acct-pill is-muted">未登录</span>';
    }
    if (isWorkbuddyIntlFree(engine, acct)) {
      const nums = freeQuotaNumbers(acct);
      const planTag = showPlanTag && acct.plan
        ? `<span class="multi-acct-plan-tag mono">${escapeHtml(acct.plan)}</span>`
        : '';
      const known = isWorkbuddyFreeQuotaKnown(acct);
      if (!known) {
        return `<span class="multi-acct-pill is-muted" title="${escapeHtml(acct.note || '限额未知 / 待刷新')}">限额未知 / 待刷新</span>${planTag}`;
      }
      const usedPct = nums.pct;
      const hasPct = usedPct != null;
      const remPct = hasPct ? Math.max(0, 100 - usedPct) : null;
      const tone = hasPct ? quotaRemainingTone(remPct) : '';
      const remainTxt = nums.remain != null ? fmtCompactCredit(nums.remain) : (nums.total != null && nums.used != null ? fmtCompactCredit(Math.max(0, nums.total - nums.used)) : '—');
      const totalTxt = nums.total != null ? fmtCompactCredit(nums.total) : '';
      const usedTxt = nums.used != null ? fmtCompactCredit(nums.used) : '—';
      const resetSource = (Array.isArray(acct.windows) && acct.windows.find(w => w && (w.kind === 'free_quota' || w.reset_at_iso || w.reset_at))) || acct;
      const hasReset = quotaTimestamp(resetSource.reset_at) != null || quotaTimestamp(resetSource.reset_at_iso) != null || Boolean(resetSource.reset_text);
      const resetTxt = hasReset ? fmtResetTime(resetSource, false) : '';
      const pctTxt = hasPct ? ` · 剩余 ${remPct.toFixed(0)}%（已用 ${usedTxt}）` : (nums.used != null ? ` · 已用 ${usedTxt}（占比未知）` : '');
      const title = `周期额度 · 剩余 ${remainTxt}${totalTxt ? ` / 总量 ${totalTxt}` : ''}${pctTxt}${resetTxt ? ` · ${resetTxt}` : ''}`;
      const trackWidth = hasPct ? `${remPct.toFixed(1)}%` : '0';
      return `<span class="multi-acct-credit-pill mono ${tone}" title="${escapeHtml(title)}"><strong class="mono">${escapeHtml(remainTxt)}</strong>${totalTxt ? `<small>/${escapeHtml(totalTxt)}</small>` : ''}<span> 周期额度</span><i class="multi-acct-mini-track" aria-hidden="true"><i class="${tone}" style="width:${trackWidth}"></i></i></span>${planTag}`;
    }
    if (acct.display_mode === 'credits' || engine === 'workbuddy') {
      const availNum = parseQuotaNum(acct.credits_total ?? acct.credits);
      const capNum = parseQuotaNum(acct.credits_capacity);
      const availTxt = fmtCompactCredit(acct.credits_total ?? acct.credits);
      const capTxt = capNum !== null ? fmtCompactCredit(capNum) : '';
      // 已用比例优先取后端字段，其次按总额与可用积分倒推，最后回退首个窗口。
      let usedPct = parseQuotaNum(acct.credits_used_pct);
      if (usedPct === null && capNum !== null && capNum > 0 && availNum !== null) {
        usedPct = Math.min(100, Math.max(0, ((capNum - availNum) / capNum) * 100));
      }
      if (usedPct === null) {
        const winPct = Array.isArray(acct.windows) && acct.windows.length
          ? parseQuotaNum(acct.windows[0].used_pct)
          : null;
        usedPct = winPct !== null ? winPct : 0;
      }
      const remPct = Math.max(0, 100 - usedPct);
      const tone = quotaRemainingTone(remPct, { longCycle: true, lowRemainingWarning: false });
      const nearestMs = nearestCreditExpiryMs(acct);
      const nearestTxt = nearestMs !== null ? ` · 最近到期 ${fmtShortCreditExpiry(nearestMs)}` : '';
      const title = `可用 ${availTxt} 积分${capTxt ? ` / 总额 ${capTxt}` : ''} · 剩余 ${remPct.toFixed(0)}%${nearestTxt}`;
      const planTag = showPlanTag && acct.plan
        ? `<span class="multi-acct-plan-tag mono">${escapeHtml(acct.plan)}</span>`
        : '';
      return `<span class="multi-acct-credit-pill mono ${tone}" title="${escapeHtml(title)}"><strong class="mono">${escapeHtml(availTxt)}</strong>${capTxt ? `<small>/${escapeHtml(capTxt)}</small>` : ''}<span> 积分</span><i class="multi-acct-mini-track" aria-hidden="true"><i class="${tone}" style="width:${remPct.toFixed(1)}%"></i></i></span>${planTag}`;
    }
    const wins = normalizeQuotaWindows(engine, acct.windows || []);
    if (!Array.isArray(wins) || wins.length === 0) {
      return `<span class="multi-acct-pill is-muted">${accountQuotaIssue(acct) ? '额度异常' : '暂无额度'}</span>`;
    }
    return wins.map((w) => {
      const used = Math.min(100, Math.max(0, Number(w.used_pct || 0)));
      const remNum = Math.max(0, 100 - used);
      const remStr = Number.isInteger(remNum) ? String(remNum) : remNum.toFixed(1);
      const usedStr = Number.isInteger(used) ? String(used) : used.toFixed(1);
      const tone = quotaWindowTone(w);
      const label = w.label || w.window || '额度';
      const short = shortQuotaWindowLabel(engine, w);
      return `<span class="multi-acct-win-pill mono ${tone}" aria-label="${escapeHtml(`${short} 剩余 ${remStr}%`)}" title="${escapeHtml(`${label} · 剩余 ${remStr}%（已用 ${usedStr}%）`)}"><em>${escapeHtml(short)}</em><b>${remStr}%</b></span>`;
    }).join('');
  }

  // 按实际列数给瓦片与详情排序：详情永远跟在所在排最后一张瓦片之后，
  // 避免展开项跨整行挤压后续瓦片；一列布局时则自然紧跟自己的账号。
  function syncMultiAcctGridOrder(grid) {
    if (!grid?.querySelectorAll) return;
    const columns = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).filter(Boolean);
    const cols = Math.max(1, columns.length);
    [...grid.querySelectorAll(':scope > .multi-acct-item')].forEach((item, idx) => {
      const rowOrder = Math.floor(idx / cols) * 10;
      item.style.order = String(rowOrder + (idx % cols));
      const detailId = item.querySelector('[data-acct-toggle]')?.getAttribute('aria-controls');
      const sibling = item.nextElementSibling;
      const detail = (detailId && grid.querySelector('#' + CSS.escape(detailId)))
        || (sibling?.classList.contains('multi-acct-detail') ? sibling : null);
      // 同排多个详情共用order，由DOM顺序保证稳定，且不会越过下一排瓦片。
      if (detail) detail.style.order = String(rowOrder + 9);
    });
  }

  // 平板横竖屏、侧栏伸缩等布局变化后，重新按真实列数对齐详情。
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', () => {
      document.querySelectorAll('.multi-acct-grid').forEach(syncMultiAcctGridOrder);
    }, { passive: true });
  }

  // 同步「全部展开 / 全部收起」按钮的文案与下一次动作。
  function syncMultiAccountExpandAll(container) {
    if (!container) return;
    const btn = container?.closest('.quota-card')?.querySelector('[data-acct-expand-all]');
    if (!btn) return;
    const cards = [...container.querySelectorAll('[data-acct-card]')];
    const allExpanded = cards.length > 0 && cards.every(card => Boolean(state.usageExpandedAccts?.[card.dataset.acctCard]));
    btn.dataset.expandNext = allExpanded ? '0' : '1';
    btn.textContent = allExpanded ? '全部收起' : '全部展开';
  }

  // 主审子做模式下解析该引擎当前生效的子代理账号；模式不符、依赖缺失或账号不在列表时返回 null。
  function resolveUsageSubagentAccount(engine, list) {
    // state 或子代理选项依赖缺失（沙盒环境）时按未启用处理，避免抛异常。
    if (typeof state === 'undefined' || !state || state.permissionMode !== 'delegate') return null;
    if (typeof subagentOptions !== 'function' || !Array.isArray(list) || !list.length) return null;
    const opt = subagentOptions();
    if (!opt || opt.default_subagent !== engine) return null;
    const subId = String(opt.default_subagent_account || '').trim();
    if (!subId) return null;
    return list.find(a => String(a?.account_id || '') === subId) || null;
  }

  // 每日基础积分：保留合法 0 值，缺失或非法时按逻辑引擎与站点回退。
  function wbCheckinFallbackCredit(checkin, engine) {
    const raw = checkin?.daily_credit;
    if (raw !== null && raw !== undefined && !Number.isNaN(Number(raw))) return Number(raw);
    return uiWorkbuddyIntl(engine) || checkin?.site === 'International' ? 25 : 100;
  }

  // 有月累计里程碑时展示下一档奖励，国内传统连签保持原有简洁文案。
  function formatWbCheckinProgress(checkin) {
    const milestones = checkin?.milestones;
    if (!Array.isArray(milestones) || !milestones.length) {
      return checkin?.streak_days ? `（连签 ${checkin.streak_days} 天）` : '';
    }
    const cumulativeDays = Number(checkin.cumulative_days ?? checkin.streak_days ?? 0) || 0;
    const nextMs = milestones.find(ms => ms && ms.claimed !== true && Number(ms.days) > cumulativeDays);
    const progress = nextMs
      ? `再签 ${Math.max(0, Number(nextMs.days) - cumulativeDays)} 天 +${Number(nextMs.credit) || 0}`
      : '阶梯已满';
    return `（本月累计 ${cumulativeDays} 天 · ${progress}）`;
  }

  // 今日已领取时紧凑展示阶梯加赠，未领取或没有加赠时不占用文案。
  function wbCheckinBonusText(checkin) {
    const bonus = Number(checkin?.bonus_credit || 0);
    return bonus > 0 && checkin?.today_checked_in ? ` +${bonus}加赠` : '';
  }

  function multiAccountExpandAllButton(q) {
    if (q.is_custom || !state.engineAccounts) return '';
    const { list, totalCount } = resolveMultiAccountList(q);
    if (totalCount <= 1) return '';
    const showAll = Boolean(state.usageShowAllAccts?.[q.engine]);
    const { visible } = selectMultiAccountVisibility(list, showAll);
    if (list.length < 2) return '';
    const allExpanded = visible.every(a => Boolean(state.usageExpandedAccts?.[`${q.engine}:${a.account_id ?? ''}`]));
    const panelId = `multi-acct-grid-${escapeHtml(q.engine)}`;
    return `<button type="button" class="soft-btn is-sm is-ghost multi-acct-expand-all-btn" data-acct-expand-all="${escapeHtml(q.engine)}" data-expand-next="${allExpanded ? '0' : '1'}" aria-controls="${panelId}">${allExpanded ? '全部收起' : '全部展开'}</button>`;
  }

  function renderMultiAccountQuotaSublist(q) {
    if (q.is_custom || !state.engineAccounts) return "";
    const grp = engineGroup(q.engine);
    const { list, totalCount } = resolveMultiAccountList(q);
    if (totalCount <= 1) return "";
    if (list.length <= 1) {
      return `<div class="multi-acct-quotas">${accountQuotaButton(q.engine, `查看全部 ${totalCount} 个账号的容量与限额`)}</div>`;
    }
    // 展开态按引擎记忆；默认仅展示当前、异常/冷却/限流与待签到账号，其余收进「全部账号（N）」。
    state.usageExpandedAccts ||= {};
    state.usageShowAllAccts ||= {};
    const showAll = Boolean(state.usageShowAllAccts[q.engine]);
    // 主审子做时提前解析子代理在用账号，供折叠保留与行内标识复用。
    const activeAcct = list.find(a => a.is_active);
    const subagentAcct = resolveUsageSubagentAccount(q.engine, list);
    const subagentOnlyId = (subagentAcct && subagentAcct.account_id !== activeAcct?.account_id) ? subagentAcct.account_id : '';
    const { visible, hiddenCount, folded } = selectMultiAccountVisibility(list, showAll);
    const acctKeyOf = acct => `${q.engine}:${acct.account_id ?? ''}`;
    const detailIdOf = acct => `multi-acct-detail-${q.engine}-${String(acct.account_id ?? 'default').replace(/[^A-Za-z0-9_-]/g, '_')}`;
    // 每个账号的详情直接跟随自己的摘要行，展开时不跳到列表底部。
    // 只有各账号套餐存在差异时才在紧凑行展示套餐标签，相同套餐只在详情区保留。
    const showPlanTag = new Set(list.map(a => String(a.plan || ''))).size > 1;
    // 安全读取当前引擎主模型锁定账号：依赖缺失（沙盒或片段单独加载）时按未锁定处理。
    const lockedId = typeof lockedMainAccount === 'function' ? lockedMainAccount(q.engine) : '';
    const itemsHtml = visible.map(acct => {
      const acctKey = acctKeyOf(acct);
      const detailId = detailIdOf(acct);
      const expanded = Boolean(state.usageExpandedAccts[acctKey]);
      // 优先取实时账号组中的最新展示名，改名或本地来源均实时同步
      const liveName = typeof accountName === "function"
        ? accountName(q.engine, acct.account_id)
        : grp.items?.find(r => r.id === acct.account_id)?.name;
      const label = escapeHtml(liveName || acct.account_label || acct.account_id || "");
      const activeBadge = acct.is_active ? '<span class="subtle-tag is-ok">当前使用</span>' : '';
      const activeDot = acct.is_active ? '<span class="multi-acct-active-dot" aria-hidden="true"></span>' : '';
      // 子代理在用账号在瓦片头显示轻量标，避免挤占三列网格中的指标空间。
      const subagentBadge = !acct.is_active && subagentOnlyId && acct.account_id === subagentOnlyId
        ? '<span class="subtle-tag is-accent" data-subagent-active-badge="1" title="当前主审子做子代理正在使用此账号">子代理在用</span>'
        : '';
      // 主模型锁定徽标：账号与锁定目标一致时展示，与「当前使用」「子代理在用」标签并列不重叠。
      const lockBadge = lockedId && lockedId === acct.account_id
        ? '<span class="multi-acct-lock-badge" data-account-locked-badge="1">已锁定</span>'
        : '';
      const issue = accountQuotaIssue(acct);
      const acctCdState = getAccountCooldownState(acct);
      const acctPartialTitle = acctCdState.partialLimited
        ? `部分模型 429：${(acctCdState.modelTitles || []).join('、') || '部分模型'}${acctCdState.primary ? ` · ${cooldownRemainingText(acctCdState.primary)}` : ''} · 其余/付费模型仍可用`
        : '';
      const issueText = issue || (acctCdState.accountLimited
        ? '整号 429 限流中'
        : (acctCdState.partialLimited ? `部分模型 429（${(acctCdState.modelTitles || []).join('、') || '部分模型'}）` : ''));
      const issueDot = issueText
        ? `<span class="multi-acct-issue-dot${!issue && acctCdState.partialLimited && !acctCdState.accountLimited ? ' is-partial' : ''}" title="${escapeHtml(issueText)}" aria-label="额度异常"></span>`
        : '';
      const metricsHtml = renderCompactAccountMetrics(q.engine, acct, showPlanTag);
      // 紧凑行右侧操作区独立于展开按钮，避免点击操作时误触折叠。
      const isIntlFree = isWorkbuddyIntlFree(q.engine, acct);
      // 双站签到独立于国际站免费模型额度，缺失数据或明确停用时不渲染。
      const isWbCheckin = uiCheckinSupported(q.engine)
        && acct.logged_in && Boolean(acct.checkin) && acct.checkin.active !== false;
      const acctExitId = uiWorkbuddyFamily(q.engine)
        ? String(acct.exit_id || (engineGroup(q.engine)?.items || []).find(r => r && r.id === acct.account_id)?.exit_id || '').trim()
        : '';
      const acctExitSpec = acctExitId ? (state.exits || []).find(ex => ex && ex.id === acctExitId) : null;
      const acctExitShort = acctExitId
        ? (acctExitSpec ? (typeof exitDisplayShortName === 'function' ? exitDisplayShortName(acctExitSpec) : acctExitSpec.name) : acctExitId)
        : '';
      const siteTag = acctExitShort
        ? `<span class="subtle-tag" data-acct-exit="${escapeHtml(acctExitId)}" title="账号固定出口（防风控）">${escapeHtml(acctExitShort)}</span>`
        : ((q.engine === 'workbuddy' && acct.site)
          ? `<span class="subtle-tag" data-acct-site="${escapeHtml(acct.site)}">${escapeHtml(wbSiteLabel(acct.site))}</span>`
          : '');
      // 瓦片已提供快捷领取/切换，展开区只保留瓦片未展示的操作，避免重复按钮。
      const hasClaimBtn = Boolean(isWbCheckin && !acct.checkin.today_checked_in);
      const switchBtn = !acct.is_active
        ? `<button type="button" class="soft-btn is-sm is-ghost" data-usage-switch-acct="${escapeHtml(acct.account_id || '')}" data-engine="${escapeHtml(q.engine)}">切换使用</button>`
        : '';
      const quickClaimBtn = hasClaimBtn
        ? `<button type="button" class="soft-btn is-xs is-accent" data-wb-claim-acct="${escapeHtml(acct.account_id || '')}" data-wb-engine="${escapeHtml(q.engine)}" title="立即领取今日积分">+${wbCheckinFallbackCredit(acct.checkin, q.engine)}</button>`
        : '';
      const quickSwitchBtn = !hasClaimBtn && !acct.is_active
        ? `<button type="button" class="soft-btn is-xs is-ghost" data-usage-switch-acct="${escapeHtml(acct.account_id || '')}" data-engine="${escapeHtml(q.engine)}" title="切换使用此账号">切</button>`
        : '';
      // 每个已登录账号独立查询；网关绑定账号不显示官方即时查额入口。
      const queryBtn = canLiveQueryQuota({...q, ...acct, engine: q.engine})
        ? quotaQueryButton(q, acct.account_id || '', false)
        : '';
      const detailActionHtml = !quickSwitchBtn && switchBtn
        ? `<div class="multi-acct-detail-actions">${switchBtn}</div>`
        : '';
      const tileActionsHtml = quickClaimBtn || quickSwitchBtn
        ? `<div class="multi-acct-actions">${quickClaimBtn || quickSwitchBtn}</div>`
        : '';
      // 详情区沿用原有字段组织方式，便于保持既有信息密度与测试契约。
      const loginTag = `<span class="subtle-tag">${acct.logged_in ? "已登录" : "未登录"}</span>`;
      // 整号 429 红色、仅部分模型 429 温和琥珀，并附具体受限模型与恢复时间。
      const rateLimitedTag = acctCdState.accountLimited
        ? '<span class="subtle-tag is-err acct-rate-limited acct-429-tag is-account">整号 429 限流</span>'
        : (acctCdState.partialLimited
          ? `<span class="subtle-tag is-warn acct-rate-limited acct-429-tag is-partial" title="${escapeHtml(acctPartialTitle)}">部分模型 429</span>`
          : '');
      const cooldownHtml = renderCooldownBadges(acctCdState.cooldowns);
      const tokenUsageHtml = renderAccountTokenUsage(acct.token_usage);
      const planPill = acct.plan ? `<span class="plan-pill mono">${escapeHtml(acct.plan)}</span>` : "";
      const acctInfo = acct.account ? `<span class="mono">${escapeHtml(acct.account)}</span>` : "";
      const updated = quotaTimestamp(acct.updated_at);
      const status = [issue, updated && `上次更新 ${quotaClock.format(updated)}`].filter(Boolean).join(' · ');
      const winsHtml = renderQuotaWindowsHtml(normalizeQuotaWindows(q.engine, acct.windows || []), acct.display_mode === "credits" && !isIntlFree);
      const validForecasts = (acct.forecasts || []).filter(f => f && f.est_limit_tokens > 0);
      let forecastLine = validForecasts.length
        ? `<div class="quota-note mono">${validForecasts.map(f => `${escapeHtml(f.label || f.window || "额度")} 上限 ≈ ${fmtForecastTokens(f.est_limit_tokens)} / 余 ${fmtForecastTokens(f.est_remaining_tokens || 0)}`).join(" · ")}</div>`
        : "";
      if (isIntlFree) {
        const freeRows = (Array.isArray(acct.forecasts) && acct.forecasts.length ? acct.forecasts : workbuddyFreeQuotaForecasts(acct))
          .filter(row => isWorkbuddyFreeQuotaForecastRow(row, acct));
        if (freeRows.length) {
          forecastLine = `<div class="quota-note mono">${freeRows.map(row => {
            const label = safeFreeQuotaText(row.label, '周期额度');
            const known = isWorkbuddyFreeQuotaKnown(row);
            if (!known) return `${escapeHtml(label)}：限额未知 / 待刷新`;
            const { pct, remPct } = freeQuotaDisplayParts(row);
            const resetSource = { reset_at: row.reset_at, reset_at_iso: row.reset_at_iso, reset_text: row.reset_text };
            const hasReset = quotaTimestamp(resetSource.reset_at) != null || quotaTimestamp(resetSource.reset_at_iso) != null || Boolean(resetSource.reset_text);
            const resetTxt = hasReset ? fmtResetTime(resetSource, false) : '';
            const exhausted = row.status === 'exhausted' || (pct != null && pct >= 100);
            const pctText = pct == null ? '占比未知' : `已用 ${pct}%`;
            const remText = remPct == null ? '—' : `${remPct}%`;
            return `${escapeHtml(label)}：${pctText} · 剩余 ${remText}${resetTxt ? ` · ${escapeHtml(resetTxt)}` : ''} · ${exhausted ? '已耗尽（等待重置恢复）' : '耗尽预测：当前周期内仍可用'}`;
          }).join(' · ')}</div>`;
        }
      }
      // 双站详情区只保留签到状态与自动领开关，快捷领取与切换入口不重复渲染。
      let checkinHtml = "";
      if (isWbCheckin) {
        const ck = acct.checkin, credit = wbCheckinFallbackCredit(ck, q.engine);
        const streak = formatWbCheckinProgress(ck);
        const bonusTxt = wbCheckinBonusText(ck);
        // 签到消息仅在存在时作为状态标签的悬浮提示，避免空数据渲染多余属性。
        const tagTitle = ck.last_message ? ` title="${escapeHtml(ck.last_message)}"` : "";
        const stateTxt = ck.today_checked_in ? `✓ 今日 +${credit} 积分已领${bonusTxt}${streak}` : `今日 +${credit} 待领${streak}`;
        // 当天使用该账号时会随使用过程自动签到，未使用时才按随机时间兜底。
        const autoTxt = ck.auto_enabled
          ? (ck.in_use_pending && !ck.today_checked_in
              ? "自动领: 开启 / 使用中将签"
              : "自动领: 开启" + (ck.next_run_label ? " / 未用随机 " + ck.next_run_label : ""))
          : "自动领: 已关闭";
        checkinHtml = `
          <div class="wb-checkin-bar wb-checkin-sub">
            <div class="wb-checkin-left">
              <span class="subtle-tag${ck.today_checked_in ? " is-ok" : ""}"${tagTitle}>${escapeHtml(stateTxt)}</span>
            </div>
            <div class="wb-checkin-right">
              <button type="button" class="soft-btn is-sm" data-wb-toggle="${ck.auto_enabled ? "0" : "1"}" data-wb-acct="${escapeHtml(acct.account_id || '')}" data-wb-engine="${escapeHtml(q.engine)}" title="当天使用该账号时在使用过程中自动签到，未使用时按随机时间兜底">${escapeHtml(autoTxt)}</button>
            </div>
          </div>
          ${ck.paused_reason ? `<div class="quota-note" style="color:var(--warn);">风控保护: ${escapeHtml(ck.paused_reason)}</div>` : ""}
        `;
      }
      const detailHtml = `
        <div class="multi-acct-detail" id="${escapeHtml(detailId)}" data-acct-detail-key="${escapeHtml(acctKey)}"${expanded ? '' : ' hidden'}>
          <div class="multi-acct-meta">${loginTag}${rateLimitedTag}${activeBadge}${lockBadge}${siteTag}${planPill}${acctInfo}${status ? `<span class="quota-note">${escapeHtml(status)}</span>` : ''}${queryBtn ? `<span class="multi-acct-meta-action">${queryBtn}</span>` : ''}</div>
          ${detailActionHtml}
          ${cooldownHtml}
          ${isIntlFree ? '' : renderCreditGroupsHtml(acct)}
          ${isIntlFree ? '' : renderCreditExpiries(acct)}
          ${isIntlFree ? '' : renderNearestCreditExpiryNote(acct)}
          ${winsHtml}
          ${forecastLine}
          ${tokenUsageHtml}
          ${checkinHtml}
        </div>`;
      return `
        <div class="multi-acct-item${expanded ? ' is-expanded' : ''}">
          <div class="multi-acct-inner${acct.is_active ? ' is-active' : ''}${expanded ? ' is-expanded' : ''}" data-acct-card="${escapeHtml(acctKey)}">
            <div class="multi-acct-row">
              <button type="button" class="multi-acct-toggle" data-acct-toggle="${escapeHtml(acctKey)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${escapeHtml(detailId)}">
                <span class="multi-acct-caret" aria-hidden="true">▸</span>
                <span class="multi-acct-ident">${activeDot}<strong class="multi-acct-name">${label}</strong>${issueDot}${subagentBadge}</span>
                <span class="multi-acct-metrics">${metricsHtml}</span>
              </button>
              ${tileActionsHtml}
            </div>
          </div>
        </div>
        ${detailHtml}
      `;
    }).join("");
    let moreBtn = '';
    if (folded) {
      const moreLabel = showAll
        ? `全部账号（${list.length}） · 收起其余账号 ▴`
        : `全部账号（${list.length}） · 展开其余 ${hiddenCount} 个账号（共 ${list.length} 个） ▾`;
      moreBtn = `<details class="multi-acct-all-accounts"><summary class="soft-btn is-sm multi-acct-more-btn" data-acct-show-more="${escapeHtml(q.engine)}" data-show-next="${showAll ? '0' : '1'}">${moreLabel}</summary></details>`;
    }
    // 积分制与周期额度采用三列瓦片，多窗口额度采用两列瓦片。
    const isCreditGrid = q.display_mode === 'credits' || q.display_mode === 'free_quota'
      || uiWorkbuddyFamily(q.engine);
    const footerActionsHtml = moreBtn
      ? `<div class="multi-acct-grid-actions">${moreBtn}</div>`
      : '';
    // 字符串先插入文档，再按浏览器实际列数排序；两处配额区渲染共用此入口。
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => {
      const grid = document.getElementById(`multi-acct-grid-${q.engine}`);
      if (grid) syncMultiAcctGridOrder(grid);
    });
    return `
      <div class="multi-acct-quotas" data-multi-acct-engine="${escapeHtml(q.engine)}">
        <div class="multi-acct-grid ${isCreditGrid ? 'is-cols-3' : 'is-cols-2'}" id="multi-acct-grid-${escapeHtml(q.engine)}">
          ${itemsHtml}
        </div>
        ${footerActionsHtml}
      </div>
    `;
  }

  // ===== 账号模型 Token 明细与 429 限流提示（可复用渲染辅助） =====
  function cooldownRemainingText(cd) {
    let sec = Number(cd?.remaining_sec);
    if (!Number.isFinite(sec)) {
      const until = cd?.until ?? cd?.until_iso;
      if (until != null) {
        const raw = Number(until);
        const ms = typeof until === 'number' || /^\d+(?:\.\d+)?$/.test(String(until).trim())
          ? (raw < 1e12 ? raw * 1000 : raw)
          : Date.parse(String(until));
        if (Number.isFinite(ms)) sec = Math.max(0, (ms - Date.now()) / 1000);
      }
    }
    if (!Number.isFinite(sec)) return '';
    if (sec <= 0) return '即将恢复';
    if (sec < 60) return `剩 ${Math.ceil(sec)}s`;
    if (sec < 3600) return `剩 ${Math.ceil(sec / 60)}m`;
    if (sec < 86400) {
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      return `剩 ${h}h${m ? ` ${m}m` : ''}`;
    }
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    return `剩 ${d}d${h ? ` ${h}h` : ''}`;
  }

  function renderCooldownBadges(cooldowns) {
    if (!Array.isArray(cooldowns) || !cooldowns.length) return '';
    const items = cooldowns.filter(cd => cd && typeof cd === 'object' && !isPlaceholderCooldown(cd)).map((cd) => {
      const scope = getCooldownScope(cd);
      const isAccountScope = scope === 'account';
      const label = isAccountScope
        ? (cd.is_429 === false ? '整号冷却' : '整号 429')
        : (cd.is_429 === false ? '模型冷却' : '模型 429');
      const rawModel = String(cd.model || '').trim();
      const model = isAccountScope ? '全部模型' : (cooldownModelDisplayName(cd) || rawModel || '未知模型');
      const untilCn = String(cd.until_cn || cd.until_iso || '').trim();
      const remain = cooldownRemainingText(cd);
      const reason = String(cd.reason || '').trim();
      const title = [isAccountScope ? '整号受限' : (rawModel || model), reason, untilCn ? `重置 ${untilCn}` : '', remain].filter(Boolean).join(' · ');
      const cls = `acct-cooldown-badge ${isAccountScope ? 'is-account' : 'is-partial'}`;
      return `<span class="${cls}" title="${escapeHtml(title || label)}"><b>${escapeHtml(label)}</b><span class="acct-cooldown-model">${escapeHtml(model)}</span>${untilCn ? `<span class="acct-cooldown-reset">重置 ${escapeHtml(shortCooldownUntil(untilCn))}</span>` : ''}${remain ? `<span class="acct-cooldown-remain mono">${escapeHtml(remain)}</span>` : ''}</span>`;
    }).join('');
    if (!items) return '';
    return `<div class="acct-cooldown-list" role="status">${items}</div>`;
  }

  function accountModelUsageTitle(model) {
    const parts = [
      `输入 ${fmtTokens(model?.input_tokens || 0)}`,
      `缓存 ${fmtTokens(model?.cached_tokens || 0)}`,
      `输出 ${fmtTokens(model?.output_tokens || 0)}`,
    ];
    if (Number(model?.reasoning_tokens) > 0) parts.push(`推理 ${fmtTokens(model.reasoning_tokens)}`);
    parts.push(`调用 ${Number(model?.calls) || 0} 次`);
    return parts.join(' · ');
  }

  function renderAccountTokenUsage(tokenUsage) {
    if (!tokenUsage || !Array.isArray(tokenUsage.models) || tokenUsage.models.length === 0) return '';
    const models = tokenUsage.models.filter(Boolean).slice().sort((a, b) =>
      (Number(b.total_tokens) || 0) - (Number(a.total_tokens) || 0));
    if (!models.length) return '';
    const total = Number(tokenUsage.total_tokens) || models.reduce((sum, m) => sum + (Number(m.total_tokens) || 0), 0);
    const calls = Number(tokenUsage.calls) || 0;
    const chip = (m) => {
      const rawModel = String(m.model || '默认');
      const friendlyModel = formatFriendlyModelName(rawModel, m.display_name || m.model_label);
      return `<span class="acct-token-chip" title="${escapeHtml(`${rawModel} · ${accountModelUsageTitle(m)}`)}"><span class="acct-token-model" title="${escapeHtml(rawModel)}">${escapeHtml(friendlyModel)}</span><b class="mono">${fmtTokens(m.total_tokens || 0)}</b></span>`;
    };
    const top = models.slice(0, 3).map(chip).join('');
    const rest = models.slice(3);
    const more = rest.length
      ? `<details class="acct-token-more"><summary>其余 ${rest.length} 个模型</summary><div class="acct-token-more-list">${rest.map(chip).join('')}</div></details>`
      : '';
    return `<div class="acct-token-usage"><div class="acct-token-total"><span>Token 用量</span><strong class="mono">${fmtTokens(total)}</strong>${calls ? `<small>${calls} 次调用</small>` : ''}</div><div class="acct-token-chips">${top}</div>${more}</div>`;
  }

  // 限流横幅按引擎与模型聚合，同组账号按最早恢复时间排序。
  function renderUsageCooldownBanner(activeCooldowns) {
    if (!Array.isArray(activeCooldowns) || !activeCooldowns.length) return '';
    const groups = new Map();
    const remainingSeconds = (cd) => {
      const raw = Number(cd?.remaining_sec);
      if (Number.isFinite(raw)) return raw;
      const ms = quotaTimestamp(cd?.until ?? cd?.until_iso);
      return ms === null ? Infinity : Math.max(0, (ms - Date.now()) / 1000);
    };
    for (const cd of activeCooldowns) {
      if (!cd) continue;
      const engine = String(cd.engine || '').trim();
      const model = String(cd.model || '未知模型').trim();
      const key = `${engine}|${model}`;
      if (!groups.has(key)) groups.set(key, { engine, model, entries: [] });
      groups.get(key).entries.push(cd);
    }
    const list = [...groups.values()].map(group => ({
      ...group,
      entries: group.entries.slice().sort((a, b) => remainingSeconds(a) - remainingSeconds(b)),
    })).filter(group => group.entries.length);
    if (!list.length) return '';
    const summaryText = (group) => {
      const engine = group.engine ? cleanEngineTitle(group.engine) : '';
      const earliest = group.entries[0];
      const remain = cooldownRemainingText(earliest).replace(/^剩\s*/, '');
      const recover = remain ? `${remain} 后恢复` : '等待恢复';
      if (group.entries.length === 1) {
        const name = String(earliest.account_name || earliest.account_id || '未知账号').trim();
        return `${engine ? `${engine} · ` : ''}${name} · ${group.model}（${recover}）`;
      }
      return `${engine ? `${engine} · ` : ''}${group.model}（${group.entries.length} 个账号，最早 ${recover}）`;
    };
    const visible = list.slice(0, 2);
    const more = list.length > 2 ? `<span class="usage-cooldown-more">等 ${list.length} 项</span>` : '';
    const detailRows = list.flatMap(group => group.entries.map(cd => {
      const engine = group.engine ? cleanEngineTitle(group.engine) : '';
      const name = String(cd.account_name || cd.account_id || '未知账号').trim();
      const until = String(cd.until_cn || cd.until_iso || '').trim();
      const remain = cooldownRemainingText(cd);
      const reason = String(cd.reason || '').trim();
      const title = [reason, until ? `重置 ${until}` : '', remain].filter(Boolean).join(' · ');
      return `<div class="usage-cooldown-row" title="${escapeHtml(title)}"><span class="usage-cooldown-who">${escapeHtml([engine, name].filter(Boolean).join(' · '))}</span><span class="usage-cooldown-model">${escapeHtml(group.model)}</span>${until ? `<span class="usage-cooldown-reset">重置 ${escapeHtml(shortCooldownUntil(until))}</span>` : ''}${remain ? `<span class="usage-cooldown-remain mono">${escapeHtml(remain)}</span>` : ''}</div>`;
    })).join('');
    return `<details class="usage-cooldown-banner" role="status" aria-label="429 限流摘要">
      <summary class="usage-cooldown-summary"><span class="usage-cooldown-title">429 限流</span><div class="usage-cooldown-groups">${visible.map(group => `<span class="usage-cooldown-item" title="${escapeHtml(summaryText(group))}">${escapeHtml(summaryText(group))}</span>`).join('')}${more}</div><span class="usage-cooldown-toggle">明细</span></summary>
      <div class="usage-cooldown-detail">${detailRows}</div>
    </details>`;
  }


  if (typeof window !== 'undefined') {
    window.__tailaiRenderAccountTokenUsage = renderAccountTokenUsage;
    window.__tailaiRenderCooldownBadges = renderCooldownBadges;
    window.__tailaiRenderUsageCooldownBanner = renderUsageCooldownBanner;
  }

  // 仅已安装、已登录且非网关直连的官方引擎支持按需即时查额；AGY 兼容旧能力字段。
  function canLiveQueryQuota(quota) {
    if (!quota || quota.logged_in !== true || quota.is_custom === true) return false;
    if (quota.is_gateway_binding === true || quota.gateway_binding || quota.source === '网关通道') return false;
    if (quota.installed === false) return false;
    const engine = String(quota.engine || '').trim();
    if ((state.engines || []).some(item => item?.id === engine && item.installed === false)) return false;
    return Boolean(quota.live_query_supported || (engine === 'agy' && quota.can_query_live !== false));
  }

  // 即时查额按钮按引擎与账号隔离加载态，账号行查询不会锁住其他按钮。
  function quotaQueryButton(quota, account = '', withLegacyId = false, opts = {}) {
    const engine = escapeHtml(quota.engine || '');
    const accountId = escapeHtml(account || '');
    const busy = isEngineQuotaQuerying(quota.engine, account);
    const legacyId = withLegacyId && quota.engine === 'agy' ? ' id="agyQueryQuotaBtn"' : '';
    const compatAttrs = opts.hidden ? ' style="display:none" aria-hidden="true" tabindex="-1"' : '';
    return `<button type="button" class="soft-btn is-sm is-ghost"${legacyId} data-quota-query="${engine}" data-quota-account="${accountId}"${compatAttrs}${busy ? ' disabled aria-busy="true"' : ''}>${busy ? '查询中…' : '查询配额'}</button>`;
  }

  function renderQuotaCard(q) {
    const iconSvg = iconForEngine(q.engine);
    const qCdState = getAccountCooldownState(q);
    const cooldownHtml = renderCooldownBadges(qCdState.cooldowns.length ? qCdState.cooldowns : q.cooldowns);
    const tokenUsageHtml = renderAccountTokenUsage(q.token_usage);
    const qPartialTitle = qCdState.partialLimited
      ? `部分模型 429：${(qCdState.modelTitles || []).join('、') || '部分模型'}${qCdState.primary ? ` · ${cooldownRemainingText(qCdState.primary)}` : ''} · 其余/付费模型仍可用`
      : '';
    let rateLimitedTag = qCdState.accountLimited
      ? '<span class="subtle-tag is-err acct-rate-limited acct-429-tag is-account">整号 429 限流</span>'
      : (qCdState.partialLimited
        ? `<span class="subtle-tag is-warn acct-rate-limited acct-429-tag is-partial" title="${escapeHtml(qPartialTitle)}">部分模型 429</span>`
        : '');
    const isIntlWb = isWorkbuddyIntlFree(q.engine, q);
    // 右上角多账号管理快捷按钮（幽灵态，避免与刷新、查额争夺视觉重心）
    const manageAcctBtn = !q.is_custom && state.engineAccounts
      ? `<button type="button" class="soft-btn is-sm is-ghost" data-manage-accounts="${escapeHtml(q.engine)}">账号管理${(engineGroup(q.engine).items?.length || 0) > 1 ? " (" + engineGroup(q.engine).items.length + ")" : ""}</button>`
      : "";
    // AGY 的 note 常带裸 UTC 时间，统一改写成应用时区显示，完整时间放入 title。
    let noteText = q.note;
    let noteTitle = '';
    if (q.engine === 'agy' && q.updated_at && /UTC/i.test(String(q.note || ''))) {
      const shortTime = formatBudgetSinceShort(q.updated_at);
      if (shortTime !== '—') {
        const tzLabel = appTimezoneInfo().label;
        noteText = `${tzLabel} ${shortTime} 更新`;
        noteTitle = ` title="${escapeHtml(tzLabel)}：${escapeHtml(formatBudgetSinceFull(q.updated_at))}"`;
      }
    }
    const acctLabelHtml = text => text ? `<span class="quota-head-acct mono">${escapeHtml(text)}</span>` : '';
    const detailActions = (extra, includeManage = true) => {
      const actions = [extra, includeManage ? manageAcctBtn : ''].filter(Boolean).join('');
      return actions ? `<div class="quota-detail-actions">${actions}</div>` : '';
    };
    // 低频信息统一收纳进单个折叠区；可领取积分时在折叠摘要右侧保留轻量快捷按钮。
    const renderFold = (parts, quickClaim = '', { includeTokenUsage = true } = {}) => {
      const foldTokenUsageHtml = includeTokenUsage ? tokenUsageHtml : '';
      // 未登录且没有历史用量时，账号管理/登录等入口已位于卡头，不再渲染空折叠行。
      if (!q.logged_in && !multi.list.some(a => a.logged_in) && !foldTokenUsageHtml) return '';
      const content = parts.filter(Boolean).join('');
      if (!content && !quickClaim) return '';
      if (!content) return `<div class="quota-fold-row is-claim-only">${quickClaim}</div>`;
      // 折叠摘要直接带出用量指标；无 Token 记录时至少说明明细范围，避免整行只有标题。
      const foldMetrics = [];
      if (foldTokenUsageHtml) {
        const tokenModels = Array.isArray(q.token_usage?.models) ? q.token_usage.models.filter(Boolean) : [];
        const totalTokens = positive(q.token_usage?.total_tokens) || tokenModels.reduce((sum, model) => sum + positive(model?.total_tokens), 0);
        foldMetrics.push(`${fmtTokens(totalTokens)} Tokens`);
        const calls = positive(q.token_usage?.calls);
        if (calls) foldMetrics.push(`${calls} 次调用`);
      } else if (multi.isMulti) {
        foldMetrics.push(`${multi.list.length} 个账号`);
      } else if (Array.isArray(q.windows) && q.windows.length) {
        foldMetrics.push(`${q.windows.length} 个额度窗口`);
      } else {
        foldMetrics.push('账号与额度信息');
      }
      const forecastSentence = usageForecastSentence(q, state.usageCache);
      return `<div class="quota-fold-row"><details class="quota-details"><summary style="width:100%;justify-content:space-between;gap:8px;"><span>用量预测</span><span class="quota-fold-summary" style="min-width:0;text-align:right;">${escapeHtml(foldMetrics.join(' · '))}${foldMetrics.length ? ' · ' : ''}${escapeHtml(forecastSentence)}</span></summary><div class="quota-details-body">${content}</div></details>${quickClaim}</div>`;
    };

    // 多账号列表解析放在分支前，单账号场景仍走原有完整渲染。
    const multi = resolveMultiAccountList(q);
    // 多账号卡头按全组汇总：红色整号不可用数量、琥珀仅部分模型限流数量。
    if (multi.isMulti && multi.list.length) {
      const listStates = multi.list.map(a => getAccountCooldownState(a));
      const blockedCount = listStates.filter(s => s.accountLimited).length;
      const partialCount = listStates.filter(s => s.partialLimited).length;
      if (blockedCount > 0) {
        rateLimitedTag = `<span class="subtle-tag is-err acct-rate-limited acct-429-tag is-account">${blockedCount > 1 ? `${blockedCount} 个整号 429 限流` : '整号 429 限流'}</span>`;
      } else if (partialCount > 0) {
        const partialModels = [];
        const seenPm = new Set();
        for (const s of listStates) {
          for (const m of s.modelTitles || []) {
            const key = String(m).toLowerCase();
            if (key && !seenPm.has(key)) { seenPm.add(key); partialModels.push(m); }
          }
        }
        const title = `部分模型 429：${partialModels.join('、') || '部分模型'} · 其余/付费模型仍可用`;
        rateLimitedTag = `<span class="subtle-tag is-warn acct-rate-limited acct-429-tag is-partial" title="${escapeHtml(title)}">${partialCount > 1 ? `${partialCount} 个部分模型 429` : '部分模型 429'}</span>`;
      }
    }

    // 积分制/周期额度通用卡片：WorkBuddy 国内与国际各自独立一张卡，也复用即时查额能力。
    if (q.display_mode === 'credits' || q.display_mode === 'free_quota' || uiWorkbuddyFamily(q.engine)) {
      const ptyEngine = escapeHtml(q.engine || 'workbuddy');
      const actionBtn = q.logged_in
        ? `<button type="button" class="soft-btn is-sm" data-pty-usage="${ptyEngine}">打开终端</button>`
        : `<button type="button" class="soft-btn is-sm" data-login-engine="${ptyEngine}">一键登录</button>`;

      const wbWins = Array.isArray(q.windows) ? q.windows : [];
      let creditsHtml = '';
      let checkinHtml = '';
      let quickClaim = '';
      if (isIntlWb) {
        const nums = freeQuotaNumbers(q);
        const known = q.logged_in && isWorkbuddyFreeQuotaKnown(q);
        if (known) {
          const remainTxt = nums.remain != null ? fmtCompactCredit(nums.remain) : (nums.total != null && nums.used != null ? fmtCompactCredit(Math.max(0, nums.total - nums.used)) : '—');
          const totalTxt = nums.total != null ? fmtCompactCredit(nums.total) : '';
          const usedTxt = nums.used != null ? fmtCompactCredit(nums.used) : '—';
          const resetSource = wbWins.find(w => w && (w.kind === 'free_quota' || w.reset_at_iso || w.reset_at)) || q;
          const hasReset = quotaTimestamp(resetSource.reset_at) != null || quotaTimestamp(resetSource.reset_at_iso) != null || Boolean(resetSource.reset_text);
          const winHasReset = wbWins.some(w => w && (quotaTimestamp(w.reset_at) != null || quotaTimestamp(w.reset_at_iso) != null || w.reset_text));
          const resetHtml = hasReset && !winHasReset ? `<div class="quota-note">${escapeHtml(fmtResetTime(resetSource, false))}</div>` : '';
          const pctTxt = nums.pct == null ? '占比未知' : `${nums.pct.toFixed(0)}%`;
          creditsHtml = `
            <div class="wb-credits-hero wb-limit-hero">
              <div>
                <span class="wb-credits-num mono">${escapeHtml(remainTxt)}</span>
                <span class="wb-credits-unit">剩余周期额度</span>
              </div>
              <span class="wb-group-pill mono">已用 ${escapeHtml(usedTxt)} / 总量 ${totalTxt || '未知'} (${escapeHtml(pctTxt)})</span>
            </div>
            ${renderQuotaWindowsHtml(wbWins, false)}
            ${resetHtml}
          `;
        } else if (q.logged_in) {
          creditsHtml = `<div class="quota-note">限额未知 / 待刷新</div>`;
          if (q.note && String(q.note) !== '限额未知 / 待刷新') creditsHtml += `<div class="quota-note">${escapeHtml(q.note)}</div>`;
        }
      } else if (q.logged_in && q.credits_total !== null && q.credits_total !== undefined) {
        const capTxt = q.credits_capacity
          ? `总额 ${escapeHtml(q.credits_capacity)} / 已用 ${escapeHtml(q.credits_used || '0')} (${escapeHtml(String(q.credits_used_pct || 0))}%)`
          : '官方实时同步';
        const nearestMs = nearestCreditExpiryMs(q);
        const nearestHtml = nearestMs !== null
          ? `<div class="quota-note mono">最近到期：${escapeHtml(fmtCreditExpiry(nearestMs))}</div>`
          : '';
        creditsHtml = `
          <div class="wb-credits-hero">
            <div>
              <span class="wb-credits-num mono">${escapeHtml(q.credits_total)}</span>
              <span class="wb-credits-unit">剩余可用积分</span>
            </div>
            <span class="wb-group-pill mono">${capTxt}</span>
          </div>
          ${renderQuotaWindowsHtml(wbWins.length > 1 ? wbWins.slice(1) : wbWins, true)}
          ${renderCreditGroupsHtml(q)}
          ${nearestHtml}
        `;
      } else if (wbWins.length > 0) {
        creditsHtml = renderQuotaWindowsHtml(wbWins, !isIntlWb);
      }
      // 双站主卡共用签到区；多账号模式只在子卡渲染，避免重复入口。
      if (uiCheckinSupported(q.engine) && q.logged_in && q.checkin && q.checkin.active !== false) {
        const ck = q.checkin;
        const streakTxt = formatWbCheckinProgress(ck);
        const bonusTxt = wbCheckinBonusText(ck);
        // 签到消息仅在存在时作为状态标签的悬浮提示，避免空数据渲染多余属性。
        const tagTitle = ck.last_message ? ` title="${escapeHtml(ck.last_message)}"` : '';
        const credit = wbCheckinFallbackCredit(ck, q.engine);
        const mainAcct = q.active_account_id || q.account_id || '';
        if (!ck.today_checked_in) {
          quickClaim = `<button type="button" class="soft-btn is-sm is-accent quota-claim-quick" id="wbClaimNowBtn" data-wb-claim-acct="${escapeHtml(mainAcct)}" data-wb-engine="${escapeHtml(q.engine)}">领 +${credit}</button>`;
        }
        const leftBadge = ck.today_checked_in
          ? `<span class="subtle-tag is-ok"${tagTitle}>✓ 今日 +${credit} 积分已领${bonusTxt}${escapeHtml(streakTxt)}</span>`
          : `<span class="subtle-tag"${tagTitle}>今日 +${credit} 积分待领${escapeHtml(streakTxt)}</span>`;
        // 当天使用该账号时会随使用过程自动签到，未使用时才按随机时间兜底。
        const autoTxt = ck.auto_enabled
          ? (ck.in_use_pending && !ck.today_checked_in
              ? '自动领: 开启 / 使用中将签'
              : '自动领: 开启' + (ck.next_run_label ? ' / 未用随机 ' + ck.next_run_label : ''))
          : '自动领: 已关闭';
        checkinHtml = `
          <div class="wb-checkin-bar">
            <div class="wb-checkin-left">${leftBadge}</div>
            <div class="wb-checkin-right">
              <button type="button" class="soft-btn is-sm" data-wb-toggle="${ck.auto_enabled ? '0' : '1'}" data-wb-acct="${escapeHtml(mainAcct)}" data-wb-engine="${escapeHtml(q.engine)}" title="当天使用该账号时在使用过程中自动签到，未使用时按随机时间兜底">${escapeHtml(autoTxt)}</button>
            </div>
          </div>
          ${ck.paused_reason ? `<div class="quota-note" style="color:var(--warn);">风控保护: ${escapeHtml(ck.paused_reason)}</div>` : ''}
        `;
      }

      // 多账号场景：卡头只展示服务名、账号汇总与当前账号，单账号明细全部下沉到折叠子列表。
      if (multi.isMulti) {
        const activeAcct = multi.list.find(a => a.is_active);
        const activeName = activeAcct
          ? (typeof accountName === 'function' ? accountName(q.engine, activeAcct.account_id) : activeAcct.account_label)
          : '';
        // 主审子做且子代理绑定到其他账号时，卡头副文本并列展示主账号与子代理账号。
        const subagentAcct = resolveUsageSubagentAccount(q.engine, multi.list);
        const subagentName = subagentAcct && subagentAcct.account_id !== activeAcct?.account_id
          ? ((typeof accountName === 'function' ? accountName(q.engine, subagentAcct.account_id) : subagentAcct.account_label) || subagentAcct.account_label)
          : '';
        const headerAcctLabel = [activeName, subagentName ? `子代理：${subagentName}` : ''].filter(Boolean).join(' · ');
        const loggedIn = multi.list.filter(a => a.logged_in);
        const intlEntries = multi.list.filter(a => isWorkbuddyIntlFree(q.engine, a));
        const creditEntries = loggedIn.filter(a => !isWorkbuddyIntlFree(q.engine, a));
        const allIntl = intlEntries.length > 0 && intlEntries.length === multi.list.length;
        const totalAvail = creditEntries.reduce((sum, a) => sum + (parseQuotaNum(a.credits_total ?? a.credits) || 0), 0);
        const totalCap = creditEntries.reduce((sum, a) => sum + (parseQuotaNum(a.credits_capacity) || 0), 0);
        const intlKnown = intlEntries.filter(a => isWorkbuddyFreeQuotaKnown(a));
        const checkinAccounts = uiCheckinSupported(q.engine)
          ? loggedIn.filter(a => a.checkin && a.checkin.active !== false)
          : [];
        const pendingCount = checkinAccounts.filter(a => !a.checkin.today_checked_in).length;
        const seatTxt = totalCap > 0
          ? `总额 ${fmtCompactCredit(totalCap)} · ${loggedIn.length}/${multi.list.length} 已登录`
          : `${loggedIn.length}/${multi.list.length} 已登录`;
        const nearestAll = creditEntries.map(a => nearestCreditExpiryMs(a)).filter(ms => ms !== null).sort((a, b) => a - b)[0];
        const nearestPill = nearestAll !== undefined ? ` · 最近到期 ${fmtShortCreditExpiry(nearestAll)}` : '';
        const checkinPill = checkinAccounts.length > 0
          ? (pendingCount > 0
            ? `<span class="subtle-tag is-warn">今日 ${pendingCount} 个待签</span>`
            : '<span class="subtle-tag is-ok">✓ 今日已全签</span>')
          : '';
        const summaryLeft = allIntl
          ? `<span class="wb-multi-total mono">${intlKnown.length ? `${intlKnown.length}/${intlEntries.length}` : '—'}</span>
                <span>${intlKnown.length ? '国际站账号周期额度' : '限额未知 / 待刷新'}</span>`
          : (intlEntries.length
            ? `<span class="wb-multi-total mono">${escapeHtml(fmtCompactCredit(totalAvail))}</span>
                <span>中国站 ${creditEntries.length} 号合计可用积分 · 国际站 ${intlEntries.length} 号按周期额度</span>`
            : `<span class="wb-multi-total mono">${escapeHtml(fmtCompactCredit(totalAvail))}</span>
                <span>${loggedIn.length} 号合计可用</span>`);
        const multiDetailParts = [
          // 活跃账号 Token 已由账号子列表展示，底部折叠区不再重复。
          noteText ? `<div class="quota-note"${noteTitle}>${escapeHtml(noteText)}</div>` : '',
          !canLiveQueryQuota(q) ? detailActions(actionBtn, false) : '',
        ];
        return `
          <div class="quota-card" data-engine="${escapeHtml(q.engine)}">
            <div class="quota-head">
              <div class="quota-brand">
                <span class="provider-dot">${iconSvg}</span>
                <span>${escapeHtml(cleanEngineTitle(q.engine))}</span>
                <span class="plan-pill mono">共 ${multi.list.length} 个账号</span>
                ${rateLimitedTag}
                ${acctLabelHtml(headerAcctLabel)}
              </div>
              <div class="quota-actions">${accountQuotaButton(q.engine, '↻ 刷新')}${multiAccountExpandAllButton(q)}${manageAcctBtn}</div>
            </div>
            <div class="wb-multi-summary is-inline">
              <div class="wb-multi-summary-left">
                ${summaryLeft}
              </div>
              <div class="wb-multi-summary-right">
                <span class="wb-group-pill mono">${escapeHtml(seatTxt)}${nearestPill ? `<span class="mono">${escapeHtml(nearestPill)}</span>` : ''}</span>
                ${checkinPill}
              </div>
            </div>
            ${cooldownHtml}
            ${renderMultiAccountQuotaSublist(q)}
            ${renderFold(multiDetailParts, '', { includeTokenUsage: false })}
          </div>
        `;
      }

      const detailParts = [
        tokenUsageHtml,
        isIntlWb ? renderCardForecastStrip(q, state.usageCache) : '',
        isIntlWb ? '' : renderCreditExpiries(q),
        checkinHtml,
        noteText && !(isIntlWb && String(noteText).includes('限额未知')) ? `<div class="quota-note"${noteTitle}>${escapeHtml(noteText)}</div>` : '',
        detailActions(''),
      ];
      return `
        <div class="quota-card" data-engine="${escapeHtml(q.engine)}">
          <div class="quota-head">
            <div class="quota-brand">
              <span class="provider-dot">${iconSvg}</span>
              <span>${escapeHtml(cleanEngineTitle(q.engine))}</span>
              ${q.plan ? `<span class="plan-pill mono">${escapeHtml(q.plan)}</span>` : (q.logged_in ? '' : '<span class="subtle-tag">未登录</span>')}
              ${rateLimitedTag}
              ${acctLabelHtml(q.account)}
            </div>
            <div class="quota-actions">${accountQuotaButton(q.engine, '↻ 刷新')}${actionBtn}</div>
          </div>
          ${cooldownHtml}
          ${creditsHtml}
          ${renderFold(detailParts, quickClaim)}
        </div>
      `;
    }

    // 5h / Weekly Percentage Window Cards (AGY, Codex, Claude, Kimi, GLM, Muse)
    const wins = normalizeQuotaWindows(q.engine, q.windows);
    const winHtml = renderSingleAccountCompactWindows(q, wins);

    let primaryAction = '';
    let secondaryActions = '';
    if (q.engine === 'agy') {
      // AGY 的「终端 /usage」始终是独有的次要入口，不扩散到其他引擎。
      secondaryActions = q.logged_in ? '<button type="button" class="soft-btn is-sm" data-pty-usage="agy">终端 /usage</button>' : '';
      if (!q.logged_in) {
        primaryAction = `<button type="button" class="soft-btn is-sm" data-login-engine="agy">一键登录</button>`;
      }
    } else if (q.engine === 'glm') {
      primaryAction = `<button type="button" class="soft-btn is-sm ${q.logged_in ? '' : 'is-accent'}" data-cfg-glm="1">${q.logged_in ? '更换 Key' : '配置 Key'}</button>`;
    } else if (q.engine === 'kimi') {
      primaryAction = `<button type="button" class="soft-btn is-sm" data-login-engine="kimi">${q.logged_in ? '终端 /usage' : '扫码登录'}</button>`;
      secondaryActions = `<button type="button" class="soft-btn is-sm" data-cfg-kimi="1">${state.kimiConfig.has_key ? '更换 Key' : '配置 Key'}</button>`;
    } else {
      primaryAction = q.logged_in
        ? `<button type="button" class="soft-btn is-sm" data-pty-usage="${escapeHtml(q.engine)}">打开终端</button>`
        : `<button type="button" class="soft-btn is-sm" data-login-engine="${escapeHtml(q.engine)}">一键登录</button>`;
    }
    const staleNote = q.engine === 'agy' && q.stale && q.error
      ? `<div class="quota-note" style="color:var(--warn);">${q.updated_at ? '本次刷新未取到有效额度，以下为 ' + escapeHtml(fmtMsgTime(q.updated_at)) + ' 的上次查询结果' : '本次刷新未取到有效额度，且暂无历史成功数据'}${q.error ? '。原因：' + escapeHtml(q.error) : ''}</div>`
      : '';

      // 多账号场景：卡头只展示服务、账号汇总与刷新/管理，窗口明细统一由网格子列表呈现。
    if (multi.isMulti) {
      const activeAcct = multi.list.find(a => a.is_active);
      const activeName = activeAcct
        ? (typeof accountName === 'function' ? accountName(q.engine, activeAcct.account_id) : activeAcct.account_label)
        : '';
      // 主审子做且子代理绑定到其他账号时，卡头副文本并列展示主账号与子代理账号。
      const subagentAcct = resolveUsageSubagentAccount(q.engine, multi.list);
      const subagentName = subagentAcct && subagentAcct.account_id !== activeAcct?.account_id
        ? ((typeof accountName === 'function' ? accountName(q.engine, subagentAcct.account_id) : subagentAcct.account_label) || subagentAcct.account_label)
        : '';
      const headerAcctLabel = [activeName, subagentName ? `子代理：${subagentName}` : ''].filter(Boolean).join(' · ');
      const multiDetailParts = [
        // 活跃账号 Token 已由账号子列表展示，底部折叠区不再重复。
        noteText && !staleNote ? `<div class="quota-note"${noteTitle}>${escapeHtml(noteText)}</div>` : '',
        detailActions(secondaryActions, false),
      ];
      return `
        <div class="quota-card" data-engine="${escapeHtml(q.engine)}">
          <div class="quota-head">
            <div class="quota-brand">
              <span class="provider-dot">${iconSvg}</span>
              <span>${escapeHtml(cleanEngineTitle(q.engine))}</span>
              <span class="plan-pill mono">共 ${multi.list.length} 个账号</span>
              ${rateLimitedTag}
              ${acctLabelHtml(headerAcctLabel)}
            </div>
            <div class="quota-actions">${accountQuotaButton(q.engine, '↻ 刷新')}${multiAccountExpandAllButton(q)}${manageAcctBtn}</div>
          </div>
          ${staleNote}
          ${cooldownHtml}
          ${renderMultiAccountQuotaSublist(q)}
          ${renderFold(multiDetailParts, '', { includeTokenUsage: false })}
        </div>
      `;
    }

    const detailParts = [
      queriedModelBadge(q),
      tokenUsageHtml,
      renderCardForecastStrip(q, state.usageCache),
      q.credits ? `<div class="quota-note mono">Credits 余额: ${escapeHtml(q.credits)}</div>` : '',
      noteText && !staleNote ? `<div class="quota-note"${noteTitle}>${escapeHtml(noteText)}</div>` : '',
      detailActions(secondaryActions),
    ];
    // 单卡刷新按钮已统一即时查额入口；保留隐藏旧 id 兼容历史选择器与加载态断言。
    const legacyAgyCompatBtn = q.engine === 'agy' && !multi.isMulti && q.logged_in
      ? quotaQueryButton(q, q.active_account_id || q.account_id || '', true, { hidden: true })
      : '';
    return `
      <div class="quota-card" data-engine="${escapeHtml(q.engine)}">
        <div class="quota-head">
          <div class="quota-brand">
            <span class="provider-dot">${iconSvg}</span>
            <span>${escapeHtml(cleanEngineTitle(q.engine))}</span>
            ${q.plan ? `<span class="plan-pill mono">${escapeHtml(q.plan)}</span>` : (q.logged_in ? '' : '<span class="subtle-tag">未登录</span>')}
            ${rateLimitedTag}
            ${acctLabelHtml(q.account)}
          </div>
          <div class="quota-actions">${accountQuotaButton(q.engine, '↻ 刷新')}${primaryAction}${legacyAgyCompatBtn}</div>
        </div>
        ${staleNote}
        ${cooldownHtml}
        ${winHtml}
        ${renderFold(detailParts)}
      </div>
    `;
  }

  let usageFeedback = null;
  // 各反馈文案宽度固定，继承 soft-btn 的 nowrap，避免按钮切换时牵引页签；错误长文案由 CSS 放宽。
  const usageRefreshButtonStyle = 'width:116px;white-space:nowrap;';

  let agyQuery = null; // 兼容旧代码读取 AGY 加载态，新请求统一由下方 Map 管理。
  const engineQuotaQueryFlights = new Map();
  // 卡片级单引擎刷新：loading Set 驱动转圈动画，Map 保证同一引擎单飞。
  const quotaCardRefreshing = new Set();
  const quotaCardRefreshFlights = new Map();
  const quotaRefreshDoneAnchors = new Map();
  const QUOTA_REFRESH_DONE_MS = 1200;
  function isQuotaCardRefreshing(engine) {
    return quotaCardRefreshing.has(String(engine || '').trim());
  }
  function quotaRefreshFeedbackKey(btn) {
    const engine = String(btn?.dataset?.quotaCardRefresh || '').trim();
    if (engine) return `quota-card:${engine}`;
    const pid = String(btn?.dataset?.checkProviderQuota || '').trim();
    return pid ? `provider-quota:${pid}` : null;
  }
  // 共享组件持有完成态、1200ms 计时与重绘保活；这里只保存无 DOM 的锚点兼容「先标记后渲染」。
  function markQuotaRefreshFeedbackKey(key, duration) {
    const feedback = globalThis.IconButtonFeedback;
    if (!feedback || !key) return;
    let anchor = quotaRefreshDoneAnchors.get(key);
    if (!anchor) {
      anchor = document.createElement('button');
      anchor.innerHTML = quotaRefreshIconSvg();
      quotaRefreshDoneAnchors.set(key, anchor);
    }
    feedback.setDone(anchor, {key, duration, idleTitle: '刷新'});
  }
  function clearQuotaCardRefreshDone(engine, sync = true) {
    const eng = String(engine || '').trim();
    if (!eng) return;
    const key = `quota-card:${eng}`;
    const anchor = quotaRefreshDoneAnchors.get(key);
    if (anchor) globalThis.IconButtonFeedback?.restore(anchor);
    quotaRefreshDoneAnchors.delete(key);
    if (sync) syncQuotaCardRefreshDom(eng, true);
  }
  function markQuotaCardRefreshDone(engine, duration = QUOTA_REFRESH_DONE_MS) {
    const eng = String(engine || '').trim();
    if (!eng) return;
    markQuotaRefreshFeedbackKey(`quota-card:${eng}`, duration);
    syncQuotaCardRefreshDom(eng);
  }
  function clearProviderQuotaRefreshDone(pid, sync = true) {
    const id = String(pid || '').trim();
    if (!id) return;
    const key = `provider-quota:${id}`;
    const anchor = quotaRefreshDoneAnchors.get(key);
    if (anchor) globalThis.IconButtonFeedback?.restore(anchor);
    quotaRefreshDoneAnchors.delete(key);
    if (sync) syncProviderQuotaRefreshDom(id, true);
  }
  function markProviderQuotaRefreshDone(pid, duration = QUOTA_REFRESH_DONE_MS) {
    const id = String(pid || '').trim();
    if (!id) return;
    markQuotaRefreshFeedbackKey(`provider-quota:${id}`, duration);
    syncProviderQuotaRefreshDom(id);
  }
  function syncProviderQuotaRefreshDom(pid, restoring = false) {
    const id = String(pid || '').trim();
    if (!id || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const busy = Boolean(state.providerQuotaChecking?.[id]);
    const done = !busy && globalThis.IconButtonFeedback?.isDoneActive(`provider-quota:${id}`) === true;
    for (const btn of document.querySelectorAll('[data-check-provider-quota]') || []) {
      if (String(btn?.dataset?.checkProviderQuota ?? btn?.getAttribute?.('data-check-provider-quota') ?? '') !== id) continue;
      if (!isIconOnlyRefreshButton(btn)) continue;
      applyQuotaRefreshButtonContent(btn, '↻ 查余额', busy, done);
      if (restoring && !busy && !done) btn.classList?.add?.('is-refresh-restoring');
    }
  }
  function syncQuotaCardRefreshDom(engine, restoring = false) {
    const eng = String(engine || '').trim();
    if (!eng || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const busy = isQuotaCardRefreshing(eng) || Boolean(state.acctQuotaLoading?.[eng]?.force);
    const done = !busy && globalThis.IconButtonFeedback?.isDoneActive(`quota-card:${eng}`) === true;
    for (const btn of document.querySelectorAll('[data-quota-card-refresh]') || []) {
      if (String(btn?.dataset?.quotaCardRefresh ?? btn?.getAttribute?.('data-quota-card-refresh') ?? '') !== eng) continue;
      if (!isIconOnlyRefreshButton(btn)) {
        btn.disabled = busy;
        btn.classList?.toggle?.('is-busy', busy);
        if (busy) btn.setAttribute?.('aria-busy', 'true');
        else btn.removeAttribute?.('aria-busy');
      }
      applyQuotaRefreshButtonContent(btn, btn.dataset?.quotaLabel || '↻ 刷新', busy, done);
      if (restoring && !busy && !done) btn.classList?.add?.('is-refresh-restoring');
    }
  }
  function syncUsageRefreshFeedback(root = null) {
    const scope = root?.querySelectorAll ? root : document;
    for (const btn of scope?.querySelectorAll?.('[data-quota-card-refresh],[data-check-provider-quota]') || []) {
      if (!isIconOnlyRefreshButton(btn)) continue;
      const engine = String(btn.dataset?.quotaCardRefresh || '').trim();
      const pid = String(btn.dataset?.checkProviderQuota || '').trim();
      const busy = engine
        ? isQuotaCardRefreshing(engine) || Boolean(state.acctQuotaLoading?.[engine]?.force)
        : Boolean(state.providerQuotaChecking?.[pid]);
      const done = !busy && globalThis.IconButtonFeedback?.isDoneActive(quotaRefreshFeedbackKey(btn)) === true;
      applyQuotaRefreshButtonContent(btn, btn.dataset?.quotaLabel || '↻ 刷新', busy, done);
    }
  }
  // 原位合并单引擎最新配额卡片，保留未返回字段并局部刷新弹窗与顶部总览条。
  function applyQuotaCardUpdate(engine, card) {
    const eng = String(engine || card?.engine || '').trim();
    if (!eng || !card || typeof card !== 'object' || !state.usageCache || typeof state.usageCache !== 'object') return false;
    state.usageCache.quotas = Array.isArray(state.usageCache.quotas) ? state.usageCache.quotas : [];
    const patch = { ...card, engine: eng };
    if (patch.updated_at == null) patch.updated_at = Date.now();
    const target = state.usageCache.quotas.find(q => q && q.engine === eng);
    if (target) Object.assign(target, patch);
    else state.usageCache.quotas.push(patch);
    if (Array.isArray(patch.accounts_quotas) && state.accountQuotas?.[eng]) {
      state.accountQuotas[eng] = {
        ...state.accountQuotas[eng],
        accounts: patch.accounts_quotas,
        ts: Date.now(),
        revision: ++accountQuotaRevision,
      };
    }
    state.usageCache = { ...state.usageCache };
    persistUsageSnapshot();
    if (usageVisible()) {
      redrawUsageView();
      // 配额局部更新发生在天数切换飞行中时，重绘后必须继续保持目标按钮与切换忙态。
      if (usageDaysSwitch && usageDaysSwitch.days === Number(state.usageDays) && !usageDaysSwitch.settled) {
        syncUsageDaysControlsDom(state.usageDays, true);
      }
    }
    refreshOverview();
    return true;
  }
  // 单引擎刷新：POST /api/usage/quotas/refresh，维护转圈态并在返回后局部合并。
  function refreshEngineQuotaCard(engine, opts = {}) {
    const eng = String(engine || '').trim();
    if (!eng) return Promise.resolve(false);
    if (quotaCardRefreshFlights.has(eng)) return quotaCardRefreshFlights.get(eng);
    const options = opts && typeof opts === 'object' ? opts : {};
    const card = engineQuotaCard(state.usageCache, eng);
    const account = String(options.account || card?.active_account_id || engineGroup(eng)?.active || '').trim();
    const selected = options.model ?? ((state.selectedEngine === eng && state.selectedModel)
      || state.uiPrefs?.engine_models?.[eng]?.model
      || (eng === 'agy' ? selectedAgyQueryModel() : ''));
    const requestedModel = typeof selected === 'string' ? selected.trim() : '';
    const model = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(requestedModel) ? requestedModel : '';
    // 已有同引擎即时查额在途时直接复用，避免重复请求与并发写回。
    const activeQuery = engineQuotaQueryFlights.get(engineQuotaQueryKey(eng, ''))
      || (account ? engineQuotaQueryFlights.get(engineQuotaQueryKey(eng, account)) : null);
    if (activeQuery) return Promise.resolve(true);
    const revision = usageIdentity;
    clearQuotaCardRefreshDone(eng, false);
    quotaCardRefreshing.add(eng);
    syncQuotaCardRefreshDom(eng);
    let flight = null;
    flight = (async () => {
      let ok = false;
      try {
        const res = await apiFetch('/api/usage/quotas/refresh', {
          method: 'POST',
          silent: true,
          timeoutMs: 25000,
          body: JSON.stringify({ engine: eng, account, model }),
        });
        if (revision !== usageIdentity) return false;
        const next = res?.quota || res?.card || res?.data?.quota
          || (res && (res.engine === eng || res.windows || res.accounts_quotas) ? res : null);
        if (next) {
          applyQuotaCardUpdate(eng, next);
          ok = res?.ok !== false;
        } else if (res?.ok !== false) {
          applyQuotaCardUpdate(eng, { ...(card || {}), engine: eng, updated_at: Date.now() });
          ok = true;
        }
        // 业务失败可能仍是 HTTP 200，需与网络异常一样给出失败提示。
        if (!ok && res?.ok === false && !options.suppressToast && typeof showToast === 'function') {
          showToast(res.error || res.detail || '额度刷新失败，请重试');
        }
      } catch (err) {
        if (!options.suppressToast && typeof showToast === 'function') showToast(err?.message || '额度刷新失败');
        ok = false;
      } finally {
        quotaCardRefreshing.delete(eng);
        if (!flight || quotaCardRefreshFlights.get(eng) === flight) quotaCardRefreshFlights.delete(eng);
        if (revision === usageIdentity) {
          if (ok === true) markQuotaCardRefreshDone(eng, 1200);
          else clearQuotaCardRefreshDone(eng, false);
          syncQuotaCardRefreshDom(eng);
          if (usageVisible()) redrawUsageView();
          refreshOverview();
        }
      }
      return ok;
    })();
    quotaCardRefreshFlights.set(eng, flight);
    return flight;
  }
  function engineQuotaQueryKey(engine, account = '') {
    return `${String(engine || '').trim()}:${String(account || '').trim()}`;
  }
  function isEngineQuotaQuerying(engine, account = '') {
    if (engineQuotaQueryFlights.has(engineQuotaQueryKey(engine, account))) return true;
    if (engine !== 'agy' || !agyQuery) return false;
    const activeId = engineQuotaCard(state.usageCache, 'agy')?.active_account_id || engineGroup('agy')?.active || '';
    return !account || account === activeId;
  }
  function engineQuotaCard(data, engine) {
    return data?.quotas?.find(q => q.engine === engine);
  }
  let agyRevision = 0;
  let usageIdentity = 0;
  let accountQuotaRevision = 0;
  let usageLoad = null;
  let usageWorkbenchBackfillTimer = null;
  // 供事件层在强刷 busy 期间登记工作台流式广播，收尾后据此补发轻量配额回填。
  if (typeof window !== 'undefined' && window) {
    window.noteWorkbenchStreamQuotaRefreshed = forced => {
      if (usageLoad?.workbenchStream === true) {
        usageLoad.wsRefreshedDuringFlight = true;
        if (forced) usageLoad.wsRefreshedForced = true;
      }
    };
  }
  const agyCard = data => data?.quotas?.find(q => q.engine === 'agy');
  const inStandaloneUsage = () => !$('sheetOverlay')?.hidden && /用量与配额|Usage/.test($('sheetTitle')?.textContent || '');
  const usageVisible = inStandaloneUsage;
  function usageBody() {
    if (inStandaloneUsage()) return $('sheetBody');
  }
  // 按钮与加载态不依赖整页重绘，点击当帧即可反馈。
  function syncUsageDaysControlsDom(days, loading = false) {
    const body = usageBody();
    if (!body || typeof body.querySelectorAll !== 'function') return;
    for (const btn of body.querySelectorAll('[data-usage-days]')) {
      const active = Number(btn.dataset?.usageDays ?? btn.getAttribute?.('data-usage-days')) === days;
      btn.classList?.toggle?.('is-active', active);
      btn.setAttribute?.('aria-pressed', String(active));
    }
    const card = body.querySelector?.('.usage-trend-card');
    card?.classList?.toggle?.('is-switching-days', Boolean(loading));
    if (loading) card?.setAttribute?.('aria-busy', 'true');
    else card?.removeAttribute?.('aria-busy');
  }
  // 用量页所有折叠区使用稳定作用域 + 类别 + 序号作为键，覆盖渠道、引擎、账号与统计明细。
  function usageDetailsBaseKey(details) {
    if (details.id) return `id:${details.id}`;
    const budgetCard = details.closest?.('[data-budget-card]');
    if (budgetCard) return `budget:${budgetCard.dataset.budgetCard}`;
    const accountDetail = details.closest?.('[data-acct-detail-key]');
    if (accountDetail) return `account:${accountDetail.dataset.acctDetailKey}`;
    const engineCard = details.closest?.('[data-engine]');
    if (engineCard) return `engine:${engineCard.dataset.engine}`;
    if (details.closest?.('#usageScopeDetails')) return 'usage-scope';
    return 'usage-root';
  }
  function usageDetailsEntries(root) {
    if (!root?.querySelectorAll) return [];
    const counts = new Map();
    return [...root.querySelectorAll('details')].map(details => {
      const classes = [...details.classList].filter(Boolean).join('.') || 'details';
      const base = `${usageDetailsBaseKey(details)}|${classes}`;
      const index = counts.get(base) || 0;
      counts.set(base, index + 1);
      return [`${base}|${index}`, details];
    });
  }
  function captureUsageDetailsState(root) {
    const captured = new Map();
    for (const [key, details] of usageDetailsEntries(root)) {
      captured.set(key, {open: Boolean(details.open), scrollTop: Number(details.scrollTop) || 0});
    }
    return captured;
  }
  function restoreUsageDetailsState(root, captured) {
    if (!captured?.size) return;
    for (const [key, details] of usageDetailsEntries(root)) {
      const previous = captured.get(key);
      if (!previous) continue;
      details.open = previous.open;
      if (previous.open) details.setAttribute('open', '');
      else details.removeAttribute('open');
      details.scrollTop = previous.scrollTop;
    }
  }
  function syncUsageTopRowDom(topRow) {
    for (const btn of topRow?.querySelectorAll?.('[data-usage-tab]') || []) {
      const active = (btn.dataset?.usageTab ?? btn.getAttribute?.('data-usage-tab')) === state.usageTab;
      btn.classList?.toggle?.('is-active', active);
      btn.setAttribute?.('aria-pressed', String(active));
    }
    const btn = topRow?.querySelector?.('.usage-refresh-btn');
    if (!btn) return;
    const {label, tone, busy} = usageRefreshButtonState();
    btn.setAttribute('class', `soft-btn usage-refresh-btn${tone}${busy ? ' is-busy' : ''}`);
    btn.style.width = '116px';
    btn.style.whiteSpace = 'nowrap';
    btn.disabled = busy;
    btn.setAttribute('aria-live', 'polite');
    if (busy) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
    if (btn.innerHTML !== label) btn.innerHTML = label;
  }

  function redrawUsageView() {
    const body = usageBody();
    if (!body) return;
    // 新工作台只做分区局部更新，保留主从骨架、滚动位置与手机抽屉状态。
    if (body.querySelector?.('[data-usage-workbench]')) {
      redrawUsageWorkbench();
      return;
    }
    // 重绘前记录滚动与全部折叠状态，查余额/刷新结束后原样恢复。
    const prevScrollTop = typeof body.scrollTop === 'number' ? body.scrollTop : null;
    const detailsState = captureUsageDetailsState(body);
    // 静默刷新沿用同一表单，保留草稿、焦点及正在提交的状态。
    const panel = body.querySelector?.('.budget-panel'), active = document.activeElement;
    const gatewayFocus = active?.matches?.('[data-gw-detail-close]') ? '[data-gw-detail-close]' :
      active?.matches?.('[data-gw-detail-toggle]') ? '[data-gw-detail-toggle]' : '';
    const previousNumbers = captureUsageNumbers(body);
    const topRow = body.querySelector?.('.usage-top-row');
    const pane = body.querySelector?.('.usage-sheet-pane');
    if (topRow && pane) {
      // 顶部主切换栏永不死亡：仅更新激活态和独立内容容器，滑块/Observer 全部保留。
      syncUsageTopRowDom(topRow);
      pane.innerHTML = renderUsageSheetPane();
    } else {
      body.innerHTML = renderUsageSheetContent();
    }
    restoreUsageDetailsState(body, detailsState);
    syncUsageMotionNumbers(body, previousNumbers);
    syncMotionSliders();
    if (prevScrollTop !== null) body.scrollTop = prevScrollTop;
    const replacement = body.querySelector?.('.budget-panel');
    if (panel?.dataset?.budgetSave && replacement?.dataset?.budgetSave === panel.dataset.budgetSave) {
      replacement.replaceWith(panel);
      if (panel.contains(active)) active.focus({preventScroll:true});
    }
    if (gatewayFocus) body.querySelector(gatewayFocus)?.focus({preventScroll:true});
    syncUsageRefreshFeedback(body);
  }

  // 非真实 DOM 兜底整区渲染缓存：同一统计快照对象与视图状态重复切换时直接复用 HTML，避免双档秒切重复拼接与解析。
  const usageAnalyticsPaneHtmlCache = new WeakMap();
  function usageAnalyticsPaneHtmlCacheKey(cache, an, days) {
    // 仅缓存默认模型排行；账号排行依赖实时账号目录，服务排行依赖配额积分，且价格覆写会改变单价明细。
    if (usageRankTab() !== 'model') return '';
    if (!Array.isArray(an?.by_model) || !an.by_model.length) return '';
    const overrides = state.modelMetadataOverrides;
    if (overrides && typeof overrides === 'object' && Object.keys(overrides).length) return '';
    const exitTraffic = Array.isArray(cache?.exit_traffic) ? cache.exit_traffic : [];
    const exitSig = exitTraffic.map(item => [
      item?.id, item?.name, item?.short_name, item?.ip, item?.ok === false ? 0 : 1,
      item?.tx_bytes, item?.rx_bytes, item?.total_conns, item?.blocked_conns,
    ].join(':')).join('|');
    return [
      Number(state.usageDays), Number(days), String(state.usageSelectedDate || ''),
      usageRankShowAll('model') ? 1 : 0, usageDaysSwitchBusy(an) ? 1 : 0, exitSig,
    ].join('|');
  }
  function cachedUsageAnalyticsPaneHtml(cache, an, days) {
    const key = usageAnalyticsPaneHtmlCacheKey(cache, an, days);
    if (!key || !an || typeof an !== 'object') return renderUsageAnalyticsPane(cache);
    let entries = usageAnalyticsPaneHtmlCache.get(an);
    const cached = entries?.get(key);
    if (typeof cached === 'string') return cached;
    const html = renderUsageAnalyticsPane(cache);
    if (!entries) {
      entries = new Map();
      usageAnalyticsPaneHtmlCache.set(an, entries);
    }
    // 单份统计快照只保留少量视图状态缓存，避免长时间交互累积过多字符串。
    if (entries.size >= 8) entries.delete(entries.keys().next().value);
    entries.set(key, html);
    return html;
  }

  // 仅更新消耗统计区域，保留顶部页签栏与两个分段控件的 DOM 节点。
  function redrawUsageAnalyticsPane() {
    const body = usageBody();
    if (!body) return;
    if (body.querySelector?.('[data-usage-workbench]')) {
      // 新工作台：真实 DOM 下切换天数只局部重绘右侧详情并同步左栏概览副标题，保留目录节点与滚动位置；非真实 DOM 兜底整区重建。
      const workbenchRoot = body.querySelector('[data-usage-workbench]');
      if (typeof workbenchRoot?.getBoundingClientRect === 'function' && redrawUsageDetailOnly()) return;
      redrawUsageWorkbench();
      return;
    }
    if (state.usageTab !== 'analytics' || !state.usageCache) { redrawUsageView(); return; }
    const pane = body.querySelector?.('#usageAnalyticsPane');
    if (!pane) { redrawUsageView(); return; }
    const isRealDom = typeof window !== 'undefined' && typeof document !== 'undefined' &&
      Boolean(window.HTMLElement && pane instanceof window.HTMLElement && pane.ownerDocument === document);
    const prevScrollTop = typeof body.scrollTop === 'number' && body.scrollTop > 0 ? body.scrollTop : 0;
    const detailsState = captureUsageDetailsState(pane);
    const previousNumbers = captureUsageNumbers(pane);
    const sliderHostsBefore = captureUsageSliderHosts(pane);
    const trendBody = pane.querySelector?.('.usage-trend-body');
    const details = pane.querySelector?.('#usageScopeDetails');
    const rankingBody = details?.querySelector?.('.usage-ranking-body');
    if (isRealDom && trendBody && details && rankingBody) {
      const an = currentUsageAnalytics(state.usageCache);
      trendBody.innerHTML = `${renderTrendPanel(an.daily || [], an.totals || {}, usageAnalyticsWindowDays(an, state.usageDays))}${renderTrendSvg(an.daily || [])}`;
      syncUsageDaysControlsDom(state.usageDays, usageDaysSwitchBusy(an));
      updateUsageRankingDom(details, an, state.usageCache.by_model, an);
    } else {
      // 首次渲染或非真实 DOM 环境没有可保活的骨架，保留整区渲染兜底并复用同快照 HTML。
      const an = currentUsageAnalytics(state.usageCache);
      pane.innerHTML = cachedUsageAnalyticsPaneHtml(state.usageCache, an, usageAnalyticsWindowDays(an, state.usageDays));
    }
    restoreUsageDetailsState(pane, detailsState);
    syncUsageMotionNumbers(pane, previousNumbers);
    // 局部 patch 未新增/销毁滑块宿主时跳过全页强制同步回流。
    if (usageSliderHostsChanged(sliderHostsBefore, pane)) syncMotionSliders();
    if (prevScrollTop > 0) body.scrollTop = prevScrollTop;
  }

  // 提取轻量统计特征，用于识别后台 SWR 的无变化响应。
  function usageAnalyticsSignature(an) {
    if (!an || typeof an !== 'object') return '';
    const last = Array.isArray(an.daily) ? an.daily.at(-1) : null;
    return JSON.stringify([Number(an.days || 0), an.totals || null, Array.isArray(an.daily) ? an.daily.length : 0, last?.date || '', last?.tokens || 0, last?.cost_usd || 0, Array.isArray(an.by_model) ? an.by_model.length : 0, an.date_key || '', an.revision || '']);
  }
  // 不含 revision 的实质内容签名：后台仅 revision 递增而数据未变时可跳过第二次 DOM 重绘。
  function usageAnalyticsContentSignature(an) {
    if (!an || typeof an !== 'object') return '';
    const last = Array.isArray(an.daily) ? an.daily.at(-1) : null;
    const tot = an.totals || {};
    return JSON.stringify([
      Number(an.days || 0),
      positive(tot.turns),
      positive(tot.today_tokens),
      positive(tot.total_tokens ?? tot.tokens),
      positive(tot.input_tokens),
      positive(tot.cached_tokens),
      positive(tot.output_tokens),
      positive(tot.cost_usd),
      positive(tot.cache_hit_pct),
      Array.isArray(an.daily) ? an.daily.length : 0,
      last?.date || '',
      positive(last?.tokens),
      positive(last?.turns),
      positive(last?.cost_usd),
      Array.isArray(an.by_model) ? an.by_model.length : 0,
      Array.isArray(an.by_engine) ? an.by_engine.length : 0,
      Array.isArray(an.by_account) ? an.by_account.length : 0,
    ]);
  }

  function persistUsageSnapshot() {
    try {
      if (!state.usageCache) return;
      state.usageCache.cache_schema_version = USAGE_CACHE_SCHEMA_VERSION;
      // 记录当前选中的窗口天数，供重开弹窗时恢复按钮与归档快照一致。
      state.usageCache.selected_days = state.usageDays;
      if (!usagePersistIsRealBrowser()) {
        // Node VM 单测无真实 DOM，保持同步落盘便于断言与即时恢复。
        localStorage.setItem(usageStorageKey, serializeUsageSnapshot());
        return;
      }
      scheduleUsageSnapshotPersist();
    } catch (_) {}
  }
  // 真实浏览器判定：仅当存在 HTMLElement 且 body 为真实节点时才启用空闲异步落盘。
  function usagePersistIsRealBrowser() {
    return typeof window !== 'undefined' && typeof document !== 'undefined'
      && Boolean(window.HTMLElement) && document.body instanceof window.HTMLElement;
  }
  let usagePersistTimer = null;
  let usagePersistIdleHandle = null;
  let usagePersistPending = false;
  function serializeUsageSnapshot() {
    if (!state.usageCache) return '';
    // 序列化时省略与 analytics 同引用的顶层 usage 副本，内存别名关系不变。
    const {usage: _omitUsage, ...snapshot} = state.usageCache;
    return JSON.stringify(snapshot);
  }
  function cancelScheduledUsagePersist() {
    if (usagePersistTimer !== null && typeof clearTimeout === 'function') clearTimeout(usagePersistTimer);
    usagePersistTimer = null;
    if (usagePersistIdleHandle !== null && typeof window !== 'undefined'
      && typeof window.cancelIdleCallback === 'function') {
      try { window.cancelIdleCallback(usagePersistIdleHandle); } catch (_) {}
    }
    usagePersistIdleHandle = null;
  }
  function flushUsageSnapshotSync() {
    cancelScheduledUsagePersist();
    usagePersistPending = false;
    try {
      if (!state.usageCache) return;
      state.usageCache.cache_schema_version = USAGE_CACHE_SCHEMA_VERSION;
      state.usageCache.selected_days = state.usageDays;
      const serialized = serializeUsageSnapshot();
      if (serialized) localStorage.setItem(usageStorageKey, serialized);
    } catch (_) {}
  }
  function scheduleUsageSnapshotPersist() {
    usagePersistPending = true;
    // 重复调用合并为一次落盘，避免连续切换天数时反复序列化大快照。
    cancelScheduledUsagePersist();
    const run = () => {
      usagePersistTimer = null;
      usagePersistIdleHandle = null;
      if (!usagePersistPending) return;
      usagePersistPending = false;
      try {
        const serialized = serializeUsageSnapshot();
        if (serialized) localStorage.setItem(usageStorageKey, serialized);
      } catch (_) {}
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      usagePersistIdleHandle = window.requestIdleCallback(run, {timeout: 600});
    } else if (typeof setTimeout === 'function') {
      usagePersistTimer = setTimeout(run, 80);
    } else {
      run();
    }
  }
  // 页面隐藏或卸载前同步冲刷待落盘快照，避免异步空闲回调丢失最后一次切换。
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', flushUsageSnapshotSync);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushUsageSnapshotSync();
    });
  }

  // 身份变更只清理目标账号的旧 429：保留其他账号冷却与 SWR 首屏，避免整个用量缓存被清空。
  function clearAccountUsageCooldown(engine, accountId) {
    const targetId = String(accountId ?? '').trim();
    if (!targetId) return false;
    const engines = new Set(uiWorkbuddyFamily(engine)
      ? ['workbuddy', 'workbuddy_intl'] : [engine]);
    const matchesEngine = value => engines.has(String(value || '').trim());
    const matchesAccount = value => String(value ?? '').trim() === targetId;
    const clearCooldown = row => {
      if (!row || typeof row !== 'object') return;
      row.cooldowns = [];
      row.rate_limited = false;
    };
    let changed = false;
    // 账号行与配额接口是两份内存来源，卡片标签任取其一都会回显旧值。
    for (const [engineId, group] of Object.entries(state.engineAccounts || {})) {
      if (!matchesEngine(engineId)) continue;
      for (const row of group?.items || []) {
        if (!matchesAccount(row?.id) || (!row.cooldowns?.length && row.rate_limited !== true)) continue;
        clearCooldown(row);
        changed = true;
      }
    }
    for (const [engineId, bucket] of Object.entries(state.accountQuotas || {})) {
      if (!matchesEngine(engineId) || !Array.isArray(bucket?.accounts)) continue;
      for (const row of bucket.accounts) {
        if (!matchesAccount(row?.account_id) || (!row.cooldowns?.length && row.rate_limited !== true)) continue;
        clearCooldown(row);
        changed = true;
      }
    }
    if (state.usageCache) {
      for (const card of state.usageCache.quotas || []) {
        if (!card || !matchesEngine(card.engine)) continue;
        if (matchesAccount(card.active_account_id)) {
          if (card.cooldowns?.length || card.rate_limited === true) changed = true;
          clearCooldown(card);
        }
        for (const row of card.accounts_quotas || []) {
          if (!matchesAccount(row?.account_id) || (!row.cooldowns?.length && row.rate_limited !== true)) continue;
          clearCooldown(row);
          changed = true;
        }
      }
      if (Array.isArray(state.usageCache.active_cooldowns)) {
        const remaining = state.usageCache.active_cooldowns.filter(cd => !matchesEngine(cd?.engine) || !matchesAccount(cd?.account_id));
        if (remaining.length !== state.usageCache.active_cooldowns.length) {
          state.usageCache.active_cooldowns = remaining;
          changed = true;
        }
      }
      if (changed) persistUsageSnapshot();
    }
    return changed;
  }

  // 换绑/重登/删除/退登/切站/换 Key 后立即使旧快照失效，并后台强拉最新摘要。
  function invalidateAccountUsage(engine, accountId, {removeAccount = false, refresh = true} = {}) {
    clearAccountUsageCooldown(engine, accountId);
    if (removeAccount) {
      const engines = uiWorkbuddyFamily(engine) ? ['workbuddy', 'workbuddy_intl'] : [engine];
      const targetId = String(accountId ?? '').trim();
      for (const engineId of engines) {
        const bucket = state.accountQuotas?.[engineId];
        if (!Array.isArray(bucket?.accounts)) continue;
        const accounts = bucket.accounts.filter(row => String(row?.account_id ?? '').trim() !== targetId);
        if (accounts.length !== bucket.accounts.length) {
          state.accountQuotas[engineId] = {...bucket, accounts, revision: ++accountQuotaRevision};
        }
      }
    }
    invalidateUsageSnapshot({refresh: false});
    return refresh ? Promise.resolve(refreshUsageView(true, false, true)) : Promise.resolve(true);
  }

  function clearUsageSnapshot(opts = {}) {
    // 账号或授权变更时，旧的汇总与单卡请求均不得把旧账号写回。
    const hard = opts?.hard !== false;
    ++usageIdentity;
    state.acctQuotaLoading = {};
    // 渠道「查余额」的实时快照同样属于旧账，必须随快照一起清空。
    state.providerQuotaLive = {};
    ++state.usageReqSeq;
    engineQuotaQueryFlights.clear();
    agyQuery = null;
    state.usageStale = true;
    if (hard) {
      state.usageCache = null;
      try { localStorage.removeItem(usageStorageKey); } catch (_) {}
    }
    if (usageVisible()) {
      redrawUsageView();
      // 软失效保留旧快照首帧展示，同时静默补齐新账号/渠道的最新配额。
      if (!hard && opts?.refresh !== false) void refreshUsageView(false, false, false);
    }
    refreshOverview();
  }

  // 日常切号/改渠道/改凭据使用软失效：保留旧快照首帧，仅标脏并让旧在途响应失效。
  function invalidateUsageSnapshot(opts = {}) {
    return clearUsageSnapshot({...opts, hard: false});
  }

  // 汇总响应带回的渠道余额若比本地「查余额」快照更新，则同步覆盖本地实时快照。
  // 否则 usageProviderSnapshot 会一直优先返回旧的 providerQuotaLive，顶部刷新永远看不到新余额。
  function syncProviderQuotaLive(providers) {
    if (!state.providerQuotaLive || typeof state.providerQuotaLive !== 'object') state.providerQuotaLive = {};
    // 兼容小于 2000 年的数值时间戳（测试或旧数据），解析失败时按正数原值兜底。
    const toStamp = value => quotaTimestamp(value)
      ?? (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);
    for (const item of providers || []) {
      const remote = item?.remote_quota;
      if (!item?.id || !remote || typeof remote !== 'object' || !Object.hasOwn(remote, 'ok')) continue;
      const local = state.providerQuotaLive[item.id];
      if (!local) continue;
      const remoteMs = toStamp(remote.updated_at);
      const localMs = toStamp(local.updated_at);
      // 本地查询失败或缺少时间戳时视为服务端最新；否则只在服务端不早于本地时覆盖。
      if (local.ok !== true || localMs === null || (remoteMs !== null && remoteMs >= localMs)) {
        state.providerQuotaLive[item.id] = remote;
      }
    }
  }

  // 将任意支持引擎的单账号结果写回卡片与账号缓存，账号身份字段始终由本地列表维护。
  function syncEngineAccountQuota(engine, quota, accountId = '') {
    if (!quota || typeof quota !== 'object') return false;
    const {account_id, account_label, is_active, gateway_binding, accounts_quotas, ...fields} = quota;
    const card = engineQuotaCard(state.usageCache, engine);
    // 未指定账号时优先使用返回账号，其次活跃账号；指定账号时只更新对应账号行。
    const requestedId = String(accountId || account_id || '').trim();
    const activeId = String(card?.active_account_id || engineGroup(engine)?.active || '').trim();
    const targetId = requestedId || activeId;
    const merge = (list, allowActiveFallback) => {
      if (!Array.isArray(list)) return null;
      const target = targetId
        ? list.find(item => item && String(item.account_id || '') === targetId)
        : list.find(item => item && item.is_active);
      // 返回账号与活跃账号不一致时，未指定账号仍只更新活跃行，避免串号。
      const active = target || (allowActiveFallback ? list.find(item => item && item.is_active) : null);
      if (!active) return null;
      Object.assign(active, fields, {
        account_id: active.account_id,
        account_label: active.account_label,
        is_active: active.is_active,
        gateway_binding: active.gateway_binding,
      });
      return active;
    };
    const cardAccount = merge(card?.accounts_quotas, !requestedId);
    const bucket = state.accountQuotas?.[engine];
    const bucketAccount = merge(bucket?.accounts, !requestedId);
    const updateMainCard = Boolean(card) && (!requestedId || requestedId === activeId);
    if (updateMainCard) Object.assign(card, fields, {active_account_id: cardAccount?.account_id || activeId});
    if (cardAccount || bucketAccount || updateMainCard) {
      const nextRevision = ++accountQuotaRevision;
      // 汇总响应按 revision 判断本地账号缓存是否更新，写回后必须抬高版本号。
      if (bucket) {
        bucket.revision = nextRevision;
        bucket.ts = Date.now();
      }
    }
    return Boolean(cardAccount || bucketAccount || updateMainCard);
  }

  // 兼容旧调用与旧测试：AGY 专属入口统一委托通用账号同步实现。
  function syncAgyActiveAccountQuota(quota) {
    return syncEngineAccountQuota('agy', quota);
  }

  // 冷却匹配键：按 bucket + until 对齐新旧冷却项，用于继承 cd.cycle_usage。
  function cooldownMergeKey(cd) {
    if (!cd || typeof cd !== 'object') return '';
    const bucket = String(cd.bucket ?? cd.model ?? '').trim();
    const until = String(cd.until ?? cd.until_iso ?? '').trim();
    return `${bucket}|${until}`;
  }
  // 活跃冷却判定：剔除占位冷却与已过期项，避免把过期 429 周期继续上屏。
  function isActiveCooldownEntry(cd) {
    if (!cd || typeof cd !== 'object' || isPlaceholderCooldown(cd)) return false;
    return cooldownRemainingSeconds(cd) > 0;
  }
  // 新卡是否仍处于 429 活跃态：冷却明细非空或仍带限流标记。
  function hasActive429State(card) {
    if (!card || typeof card !== 'object') return false;
    if (Array.isArray(card.cooldowns) && card.cooldowns.some(isActiveCooldownEntry)) return true;
    if (card.account_rate_limited === true || card.partial_rate_limited === true) return true;
    return card.rate_limited === true && !(Array.isArray(card.cooldowns) && card.cooldowns.length);
  }
  // 引擎归属匹配：WorkBuddy 家族的中国站与国际站账号互通。
  function usageEngineFamilyMatch(left, right) {
    const a = String(left || '').trim();
    const b = String(right || '').trim();
    if (!a || !b) return false;
    return a === b || (uiWorkbuddyFamily(a) && uiWorkbuddyFamily(b));
  }
  // 账号归属匹配：兼容 account_id、id 与顶层激活账号字段。
  function usageAccountIdMatch(card, accountId) {
    const target = String(accountId ?? '').trim();
    if (!target || !card || typeof card !== 'object') return false;
    return [card.account_id, card.id, card.active_account_id]
      .some(value => String(value ?? '').trim() === target);
  }
  // 将 analytics_only 返回的 account_cycles 原位合并回配额缓存，补齐周期消耗与冷却周期。
  function applyAccountCyclesToCache(cache, accountCycles) {
    if (!cache || typeof cache !== 'object' || !Array.isArray(accountCycles) || !accountCycles.length) return false;
    let changed = false;
    const applyToTarget = (target, item) => {
      if (!target || typeof target !== 'object' || !item) return;
      const incomingCycle = item.cycle_usage && typeof item.cycle_usage === 'object' ? item.cycle_usage : null;
      if (incomingCycle) {
        target.cycle_usage = incomingCycle;
        changed = true;
      }
      const incomingCds = Array.isArray(item.cooldowns)
        ? item.cooldowns.filter(cd => cd && typeof cd === 'object' && cd.cycle_usage && isActiveCooldownEntry(cd))
        : [];
      if (!incomingCds.length) return;
      if (!Array.isArray(target.cooldowns)) target.cooldowns = [];
      for (const incoming of incomingCds) {
        const key = cooldownMergeKey(incoming);
        const hit = target.cooldowns.find(cd => cd && typeof cd === 'object' && cooldownMergeKey(cd) === key);
        if (!hit) {
          target.cooldowns.push({...incoming});
          changed = true;
        } else if (hit.cycle_usage !== incoming.cycle_usage) {
          hit.cycle_usage = incoming.cycle_usage;
          changed = true;
        }
      }
    };
    const quotas = Array.isArray(cache.quotas) ? cache.quotas : [];
    for (const item of accountCycles) {
      if (!item || typeof item !== 'object') continue;
      const itemEngine = String(item.engine || '').trim();
      const itemAccount = String(item.account_id ?? '').trim();
      if (!itemAccount) continue;
      for (const q of quotas) {
        if (!q || !usageEngineFamilyMatch(q.engine, itemEngine)) continue;
        // 顶层激活卡仅在账号归属一致时回填，避免多账号卡串号。
        if (usageAccountIdMatch(q, itemAccount)) applyToTarget(q, item);
        for (const child of Array.isArray(q.accounts_quotas) ? q.accounts_quotas : []) {
          if (child && typeof child === 'object' && usageAccountIdMatch(child, itemAccount)) applyToTarget(child, item);
        }
      }
      for (const [engineId, bucket] of Object.entries(state.accountQuotas || {})) {
        if (!usageEngineFamilyMatch(engineId, itemEngine)) continue;
        for (const acct of Array.isArray(bucket?.accounts) ? bucket.accounts : []) {
          if (acct && typeof acct === 'object' && usageAccountIdMatch(acct, itemAccount)) applyToTarget(acct, item);
        }
      }
    }
    return changed;
  }
  // quotas_only 响应缺失周期与 Token 明细时，从同账号旧卡继承，防止 429 周期被回填冲掉。
  function preserveQuotaCycleFields(nextCard, oldCards) {
    if (!nextCard || typeof nextCard !== 'object') return;
    const olds = (Array.isArray(oldCards) ? oldCards : [oldCards])
      .filter(card => card && typeof card === 'object');
    if (!olds.length) return;
    if (nextCard.token_usage == null) {
      const oldToken = olds.find(card => card.token_usage != null)?.token_usage;
      if (oldToken != null) nextCard.token_usage = oldToken;
    }
    if (nextCard.cycle_usage == null) {
      const oldCycle = olds.find(card => card.cycle_usage != null)?.cycle_usage;
      if (oldCycle != null) {
        // 429 已解除时不再保留基于旧冷却推算的精确周期。
        const staleCooldownCycle = oldCycle.source === 'cooldown' && !hasActive429State(nextCard);
        if (!staleCooldownCycle) nextCard.cycle_usage = oldCycle;
      }
    }
    if (!Array.isArray(nextCard.cooldowns) || !nextCard.cooldowns.length) return;
    for (const cd of nextCard.cooldowns) {
      if (!cd || typeof cd !== 'object' || cd.cycle_usage) continue;
      const key = cooldownMergeKey(cd);
      if (!key) continue;
      for (const old of olds) {
        const hit = (Array.isArray(old.cooldowns) ? old.cooldowns : [])
          .find(oldCd => oldCd && typeof oldCd === 'object' && oldCd.cycle_usage && cooldownMergeKey(oldCd) === key);
        if (hit) {
          cd.cycle_usage = hit.cycle_usage;
          break;
        }
      }
    }
  }
  // 仅在用量工作台已挂载时重绘详情区，避免纯数据调用触发无 DOM 异常。
  function redrawUsageDetailIfMounted() {
    try {
      if (typeof usageVisible === 'function' && usageVisible()
        && usageBody()?.querySelector?.('[data-usage-workbench]')) {
        redrawUsageDetailOnly();
      }
    } catch (_) {}
  }

  function applyUsageSummary(data, revision, acctRev) {
    if (!data || typeof data !== 'object') return;
    // 必须在 quotas_only 回填旧统计之前判断是否真正带回新统计，避免把旧快照误当新鲜数据清脏。
    const quotasOnly = data.quotas_only === true;
    const hasFreshAnalytics = Boolean(data.analytics || data.usage);
    const previousCache = state.usageCache;
    const previousAnalyticsStale = state.usageAnalyticsStale === true;
    const previousAnalyticsForQuota = previousCache?.analytics || previousCache?.usage || null;
    // 配额轻量响应不带统计：原位保留统计与多窗口归档，切回统计页无需重算。
    // 并行统计先回时 analytics 可能已合并进来，缺失的归档与出口仍须沿用旧快照。
    if (quotasOnly && previousCache) {
      const previousAnalytics = previousCache.analytics || previousCache.usage || null;
      // quotas_only=1 只刷新配额，绝不允许覆盖或清空已有统计与账号今日 Token 消耗。
      if (previousAnalytics) {
        data.analytics = previousAnalytics;
        data.usage = previousAnalytics;
      } else if (!data.analytics && !data.usage) {
        data.analytics = null;
        data.usage = null;
      }
      if (data.analytics_by_days === undefined) data.analytics_by_days = previousCache.analytics_by_days;
      if (data.exit_traffic === undefined) data.exit_traffic = previousCache.exit_traffic;
      if (data.gateways === undefined) data.gateways = previousCache.gateways;
      if (data.active_cooldowns === undefined) data.active_cooldowns = previousCache.active_cooldowns;
      if (data.custom_providers === undefined) data.custom_providers = previousCache.custom_providers;
      // quotas_only=1 卡片不含 cycle_usage 与 token_usage：按同引擎同账号从旧缓存找回并原位保留。
      const previousQuotas = Array.isArray(previousCache.quotas) ? previousCache.quotas : [];
      const findOldCards = (engine, accountId) => {
        const targetId = String(accountId ?? '').trim();
        const cards = [];
        const pushCard = card => {
          if (card && typeof card === 'object' && !cards.includes(card)) cards.push(card);
        };
        for (const oldQ of previousQuotas) {
          if (!oldQ || !usageEngineFamilyMatch(oldQ.engine, engine)) continue;
          if (targetId && usageAccountIdMatch(oldQ, targetId)) pushCard(oldQ);
          for (const child of Array.isArray(oldQ.accounts_quotas) ? oldQ.accounts_quotas : []) {
            if (!child || typeof child !== 'object') continue;
            const childId = String(child.account_id ?? child.id ?? '').trim();
            if (targetId && childId === targetId) pushCard(child);
          }
        }
        for (const [engineId, bucket] of Object.entries(state.accountQuotas || {})) {
          if (!usageEngineFamilyMatch(engineId, engine)) continue;
          for (const acct of Array.isArray(bucket?.accounts) ? bucket.accounts : []) {
            if (!acct || typeof acct !== 'object') continue;
            const acctId = String(acct.account_id ?? acct.id ?? '').trim();
            if (targetId && acctId === targetId) pushCard(acct);
          }
        }
        return cards;
      };
      for (const nextQ of Array.isArray(data.quotas) ? data.quotas : []) {
        if (!nextQ || typeof nextQ !== 'object') continue;
        const nextAccounts = Array.isArray(nextQ.accounts_quotas) ? nextQ.accounts_quotas : [];
        const activeChild = nextAccounts.find(child => child && child.is_active === true);
        const topId = String(nextQ.active_account_id || nextQ.account_id
          || activeChild?.account_id || activeChild?.id
          || (nextAccounts.length === 1 ? (nextAccounts[0]?.account_id ?? nextAccounts[0]?.id ?? '') : '') || '').trim();
        const topOld = findOldCards(nextQ.engine, topId);
        // 单账号旧卡缺少账号标识时，按同引擎顶层卡兜底继承。
        if (!topOld.length && !topId) {
          const fallback = previousQuotas.find(oldQ => oldQ && usageEngineFamilyMatch(oldQ.engine, nextQ.engine));
          if (fallback) topOld.push(fallback);
        }
        preserveQuotaCycleFields(nextQ, topOld);
        for (const nextChild of nextAccounts) {
          if (!nextChild || typeof nextChild !== 'object') continue;
          const childId = String(nextChild.account_id ?? nextChild.id ?? '').trim();
          const oldCards = childId ? findOldCards(nextQ.engine, childId) : [];
          if (oldCards.length) preserveQuotaCycleFields(nextChild, oldCards);
        }
      }
    }
    data.cache_schema_version = USAGE_CACHE_SCHEMA_VERSION;
    // 后端新旧字段兼容：usage 与 analytics 始终指向同一份统计对象。
    const analytics = data.analytics || data.usage;
    data.analytics = analytics;
    data.usage = analytics;
    if (data.timezone) state.timezone = data.timezone;
    for (const q of data.quotas || []) {
      const local = state.accountQuotas[q.engine];
      if (local?.revision > acctRev) mergeAccountQuotaCard(q, local.accounts);
      // 空账号列表不能覆盖本地缓存，否则多账号子列表会在汇总返回后瞬间缩回单账号。
      else if (local && Array.isArray(q.accounts_quotas) && q.accounts_quotas.length) local.accounts = q.accounts_quotas;
    }
    syncProviderQuotaLive(data.custom_providers);
    // 请求期间已完成任意引擎的即时查询时，保留其最新卡片，避免旧汇总覆盖。
    for (const nextCard of data.quotas || []) {
      const currentCard = engineQuotaCard(state.usageCache, nextCard.engine);
      if (revision !== agyRevision && nextCard?.logged_in && currentCard
        && !(state.accountQuotas?.[nextCard.engine]?.revision > acctRev)) {
        Object.assign(nextCard, currentCard);
      }
    }
    mergeUsageAnalyticsByDays(state.usageCache, data);
    state.usageCache = data;
    if (Array.isArray(data.account_cycles) && data.account_cycles.length) {
      // 完整汇总若携带 account_cycles，同样原位回填并刷新已挂载详情。
      applyAccountCyclesToCache(state.usageCache, data.account_cycles);
      redrawUsageDetailIfMounted();
    }
    state.usageStale = false;
    if (hasFreshAnalytics) {
      state.usageAnalyticsStale = false;
      ++usageAnalyticsSeq;
    } else if (quotasOnly) {
      // quotas_only 只代表配额新鲜：继承的统计必须与当前窗口同日同档、可证明为今日数据且原本新鲜时才保持新鲜。
      const inherited = previousAnalyticsForQuota;
      const todayKey = getTodayDateKeyCn();
      const sameWindow = Boolean(inherited) && Number(inherited?.days) === Number(state.usageDays);
      const sameDay = Boolean(inherited) && usageAnalyticsDateKey(inherited, todayKey) === todayKey;
      state.usageAnalyticsStale = !(sameWindow && sameDay && !previousAnalyticsStale);
    }
    persistUsageSnapshot();
    // 统计视图可见但缓存统计与按钮窗口不一致且没有同目标切换在途时，自动补拉轻量统计自愈对齐。
    const currentDays = Number(state.usageDays);
    const cachedAnalytics = state.usageCache?.analytics || state.usageCache?.usage;
    const sameTargetSwitch = Boolean(usageDaysSwitch && Number(usageDaysSwitch.days) === currentDays && !usageDaysSwitch.settled);
    // 仅完整页面环境可判断弹窗可见性；孤立加载本模块的单测缺少 $ 助手时跳过自动补拉。
    const analyticsViewVisible = typeof $ === 'function' && usageVisible()
      && (state.usageTab === 'analytics' || Boolean(usageBody()?.querySelector?.('[data-usage-workbench]')));
    if (analyticsViewVisible && [7, 30].includes(currentDays)
      && Number(cachedAnalytics?.days) !== currentDays && !sameTargetSwitch
      && typeof refreshUsageAnalyticsOnly === 'function') {
      void refreshUsageAnalyticsOnly({force: true, days: currentDays});
    }
  }

  function redrawEngineQuota() {
    if (state.usageTab === 'quotas' || usageBody()?.querySelector?.('[data-usage-workbench]')) redrawUsageView();
  }

  // 只提交符合后端契约的模型标识；其他引擎使用各自的当前模型。
  function selectedAgyQueryModel(){
    const selected=(state.selectedEngine==='agy'&&state.selectedModel)||state.uiPrefs?.engine_models?.agy?.model;
    const model=typeof selected==='string'?selected.trim():'';
    return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(model)?model:'';
  }
  function queriedModelBadge(quota){return quota.engine==='agy'&&quota.queried_model?`<small class="quota-note">查询模型：${escapeHtml(quota.queried_model)}</small>`:'';}
  // 任意支持引擎的单账号即时查额；同一引擎/账号单飞，不同账号互不阻塞。
  function queryEngineQuota(engine, opts = {}) {
    const normalizedEngine = String(engine || '').trim();
    if (!normalizedEngine) return Promise.resolve(false);
    const account = String(opts?.account || '').trim();
    const key = engineQuotaQueryKey(normalizedEngine, account);
    const inFlight = engineQuotaQueryFlights.get(key);
    if (inFlight) return inFlight;
    const revision = usageIdentity;
    const selected = opts?.model ?? ((state.selectedEngine === normalizedEngine && state.selectedModel)
      || state.uiPrefs?.engine_models?.[normalizedEngine]?.model
      || (normalizedEngine === 'agy' ? selectedAgyQueryModel() : ''));
    const requestedModel = typeof selected === 'string' ? selected.trim() : '';
    const model = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(requestedModel) ? requestedModel : '';
    const payload = {};
    if (account) payload.account = account;
    if (model) payload.model = model;
    // AGY 反重力查询允许稍长等待；其余实时查额使用温和超时，失败后由账号行自行进入重试态。
    const timeoutOpts = normalizedEngine === 'agy'
      ? {timeoutMs: 22000, timeoutMessage: 'Antigravity 配额查询超时，请稍后重试'}
      : {timeoutMs: 25000, timeoutMessage: '配额查询超时，请稍后重试'};
    const request = path => apiFetch(path, {
      method: 'POST',
      silent: true,
      ...timeoutOpts,
      ...(Object.keys(payload).length ? {body: JSON.stringify(payload)} : {}),
    });
    // 新后端统一入口；旧后端对 AGY 返回 404 时才回退旧接口。
    const flight = request(`/api/usage/${encodeURIComponent(normalizedEngine)}/quota-query`)
      .catch(err => {
        if (normalizedEngine !== 'agy' || Number(err?.status) !== 404) throw err;
        return request('/api/usage/agy-query');
      }).then(res => {
        if (revision !== usageIdentity) return false;
        if (!res.quota) throw new Error(res.error || '未收到配额数据');
        const quota = {...res.quota, engine: normalizedEngine, queried_model: res.queried_model ?? res.quota.queried_model};
        // 统一写回主卡片（活跃账号）与指定账号行，两种布局立即同步。
        syncEngineAccountQuota(normalizedEngine, quota, account);
        if (normalizedEngine !== 'agy' && res.ok !== false) {
          showToast(`${cleanEngineTitle(normalizedEngine)}额度已更新`);
        }
        return res.ok !== false;
      }).catch(err => {
        if (revision !== usageIdentity) return false;
        const failed = {engine: normalizedEngine, stale: true, error: err.message || '额度查询失败'};
        syncEngineAccountQuota(normalizedEngine, failed, account);
        // AGY 继续由既有事件委托给出反馈，避免同一操作出现两条提示。
        if (normalizedEngine !== 'agy') showToast(err.message || '额度未更新，请查看卡片提示');
        return false;
      }).finally(() => {
        if (engineQuotaQueryFlights.get(key) === flight) engineQuotaQueryFlights.delete(key);
        if (normalizedEngine === 'agy' && !account && agyQuery === flight) agyQuery = null;
        if (revision !== usageIdentity) return;
        ++agyRevision;
        // 抽屉按快照引用跳过重复绘制，单卡原位合并后也要通知抽屉。
        if (state.usageCache) state.usageCache = {...state.usageCache};
        persistUsageSnapshot();
        redrawEngineQuota();
        refreshOverview();
      });
    engineQuotaQueryFlights.set(key, flight);
    // 旧代码仍可读取 agyQuery 判断 AGY 主账号加载态。
    if (normalizedEngine === 'agy' && !account) agyQuery = flight;
    redrawEngineQuota();
    return flight;
  }

  // 兼容旧调用与旧测试：AGY 入口直接委托通用实现。
  function queryAgyQuota(opts = {}) {
    return queryEngineQuota('agy', opts);
  }

  // 通用即时查额委托：AGY 旧 id 仍由原事件处理，其余引擎与分账号按钮在此统一接线。
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('click', event => {
      const target = event?.target?.closest?.('[data-quota-query]');
      if (!target || target.id === 'agyQueryQuotaBtn' || target.disabled) return;
      event.preventDefault();
      const engine = target.getAttribute('data-quota-query') || '';
      const account = target.getAttribute('data-quota-account') || '';
      void queryEngineQuota(engine, {account});
    });
  }
  // 暴露通用能力，供后续波次与其他前端模块复用；薄包装保持旧契约。
  if (typeof window !== 'undefined') {
    window.queryEngineQuota = queryEngineQuota;
    window.syncEngineAccountQuota = syncEngineAccountQuota;
    window.queryAgyQuota = queryAgyQuota;
    window.syncAgyActiveAccountQuota = syncAgyActiveAccountQuota;
    window.applyQuotaCardUpdate = applyQuotaCardUpdate;
    window.refreshEngineQuotaCard = refreshEngineQuotaCard;
    window.isQuotaCardRefreshing = isQuotaCardRefreshing;
    window.markQuotaCardRefreshDone = markQuotaCardRefreshDone;
    window.markProviderQuotaRefreshDone = markProviderQuotaRefreshDone;
    window.clearProviderQuotaRefreshDone = clearProviderQuotaRefreshDone;
    window.resolveLowBalanceThreshold = resolveLowBalanceThreshold;
    window.resolveLowCreditThreshold = resolveLowCreditThreshold;
    window.balanceHealth = balanceHealth;
    window.editLowBalanceThresholds = editLowBalanceThresholds;
    window.saveLowBalanceThresholdForm = saveLowBalanceThresholdForm;
    window.syncUsageRefreshFeedback = syncUsageRefreshFeedback;
    window.quotaCardRefreshing = quotaCardRefreshing;
    window.refreshUsageAnalyticsOnly = refreshUsageAnalyticsOnly;
    window.formatFriendlyModelName = formatFriendlyModelName;
    window.resolveUsageModelBilling = resolveUsageModelBilling;
  }
  if (typeof globalThis !== 'undefined') {
    globalThis.applyQuotaCardUpdate = applyQuotaCardUpdate;
    globalThis.refreshEngineQuotaCard = refreshEngineQuotaCard;
    globalThis.isQuotaCardRefreshing = isQuotaCardRefreshing;
    globalThis.resolveLowBalanceThreshold = resolveLowBalanceThreshold;
    globalThis.resolveLowCreditThreshold = resolveLowCreditThreshold;
    globalThis.balanceHealth = balanceHealth;
    globalThis.syncUsageRefreshFeedback = syncUsageRefreshFeedback;
    globalThis.refreshUsageAnalyticsOnly = refreshUsageAnalyticsOnly;
    globalThis.formatFriendlyModelName = formatFriendlyModelName;
    globalThis.resolveUsageModelBilling = resolveUsageModelBilling;
  }

  function usageRefreshButtonState() {
    const phase = usageFeedback?.seq === state.usageReqSeq ? usageFeedback.phase : '';
    const busy = phase === 'busy';
    const label = busy ? '刷新中' : phase === 'done' ? '✓ 刷新完成' : phase === 'error' ? '刷新失败，重试' : quotaRefreshIconSvg() + '刷新全部';
    const tone = phase ? ` is-phase-${phase}` : '';
    return {label, tone, busy};
  }

  function usageRefreshButton() {
    const {label, tone, busy} = usageRefreshButtonState();
    return `<button type="button" class="soft-btn usage-refresh-btn${tone}${busy ? ' is-busy' : ''}" id="refreshUsageBtn" aria-live="polite" style="${usageRefreshButtonStyle}" ${busy ? 'disabled aria-busy="true"' : ''}>${label}</button>`;
  }

  function beginUsageFeedback(seq) {
    const feedback = usageFeedback = {seq, phase:'busy'};
    redrawUsageView();
    return feedback;
  }

  function finishUsageFeedback(feedback, phase) {
    if (usageFeedback !== feedback) return;
    feedback.phase = phase;
    const update = () => {
      const topRow = usageBody()?.querySelector?.('.usage-top-row');
      if (topRow) syncUsageTopRowDom(topRow);
      else {
        const btn = $('refreshUsageBtn');
        if (btn) btn.outerHTML = usageRefreshButton();
      }
    };
    update();
    setTimeout(() => {
      if (usageFeedback !== feedback) return;
      usageFeedback = null;
      update();
    }, 2000);
  }

  // ===== 新用量工作台：日期/账号提取助手、主从双栏渲染与局部更新 =====
  // 应用时区配置：优先 state.timezone 指定的 IANA 时区，非法或未设时安全回退东八区 UTC+8。
  function usageTimezoneConfig() {
    const raw = state?.timezone;
    const candidate = typeof raw?.name === 'string' ? raw.name.trim() : '';
    if (candidate) {
      try {
        const fmt = new Intl.DateTimeFormat('en-US', { timeZone: candidate, year: 'numeric', month: '2-digit', day: '2-digit' });
        if (fmt) return { name: candidate, valid: true };
      } catch (_) {}
    }
    return { name: 'Asia/Shanghai', valid: false };
  }
  function usageDatePartsInTimezone(nowMs, timeZone) {
    const date = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
      }).formatToParts(date);
      const map = {};
      for (const part of parts) if (part && part.type !== 'literal') map[part.type] = part.value;
      if (/^\d{4}$/.test(map.year || '') && /^\d{2}$/.test(map.month || '') && /^\d{2}$/.test(map.day || '')) {
        return { year: map.year, month: map.month, day: map.day };
      }
    } catch (_) {}
    // 安全回退东八区 UTC+8。
    const shifted = new Date(date.getTime() + 8 * 3600 * 1000);
    return {
      year: String(shifted.getUTCFullYear()),
      month: String(shifted.getUTCMonth() + 1).padStart(2, '0'),
      day: String(shifted.getUTCDate()).padStart(2, '0'),
    };
  }
  function usageTimezoneOffsetMinutes(nowMs = Date.now()) {
    const { name } = usageTimezoneConfig();
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: name, timeZoneName: 'longOffset' })
        .formatToParts(new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()));
      const label = parts.find(part => part && part.type === 'timeZoneName')?.value || '';
      const m = label.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/);
      if (m) {
        const mins = Number(m[2]) * 60 + Number(m[3] || 0);
        return m[1] === '-' ? -mins : mins;
      }
    } catch (_) {}
    return 480;
  }
  function usageTimezoneOffsetLabel(nowMs = Date.now()) {
    const minutes = usageTimezoneOffsetMinutes(nowMs);
    const sign = minutes < 0 ? '-' : '+';
    const abs = Math.abs(minutes);
    const hours = Math.floor(abs / 60);
    const rest = abs % 60;
    return `UTC${sign}${hours}${rest ? `:${String(rest).padStart(2, '0')}` : ''}`;
  }
  function getTodayDateKeyCn(nowMs = Date.now()) {
    const { name } = usageTimezoneConfig();
    const parts = usageDatePartsInTimezone(nowMs, name);
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  function shiftUsageDateKeyCn(dateKey, deltaDays) {
    const m = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return getTodayDateKeyCn();
    const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0)));
    const y = date.getUTCFullYear();
    const mo = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    return `${y}-${mo}-${d}`;
  }
  // 后端 daily[].date 为 MM-DD，统一换算为应用时区完整日期键，跨年窗口按今天倒推年份。
  function normalizeUsageDayKey(raw, todayKey = getTodayDateKeyCn()) {
    const text = String(raw ?? '').trim();
    if (!text) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
    const m = text.match(/^(\d{1,2})-(\d{1,2})$/);
    if (!m) return '';
    const mm = String(Number(m[1])).padStart(2, '0');
    const dd = String(Number(m[2])).padStart(2, '0');
    const today = String(todayKey || getTodayDateKeyCn());
    let year = Number(today.slice(0, 4)) || new Date().getFullYear();
    let candidate = `${year}-${mm}-${dd}`;
    if (candidate > today) {
      year -= 1;
      candidate = `${year}-${mm}-${dd}`;
    }
    return candidate;
  }
  // 用量统计新鲜度校验：跨天旧档与同日漂移旧档都不得当作同源缓存复用。
  function usageAnalyticsDateKey(an, todayKey = getTodayDateKeyCn()) {
    const explicit = String(an?.date_key ?? '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(explicit)) return explicit;
    const daily = Array.isArray(an?.daily) ? an.daily : [];
    const last = daily.at(-1);
    if (!last) return '';
    return normalizeUsageDayKey(last?.date, todayKey);
  }
  // 后端 revision 形如 "<ext>:<local>"，解析为两个整数用于先后比较。
  function parseUsageRevision(rev) {
    if (typeof rev !== 'string') return null;
    const m = rev.trim().match(/^(\d+):(\d+)$/);
    if (!m) return null;
    const ext = Number(m[1]);
    const local = Number(m[2]);
    if (!Number.isSafeInteger(ext) || !Number.isSafeInteger(local)) return null;
    return [ext, local];
  }
  function compareUsageRevision(a, b) {
    const pa = Array.isArray(a) ? a : parseUsageRevision(a);
    const pb = Array.isArray(b) ? b : parseUsageRevision(b);
    if (!pa || !pb) return 0;
    if (pa[0] !== pb[0]) return pa[0] < pb[0] ? -1 : 1;
    if (pa[1] !== pb[1]) return pa[1] < pb[1] ? -1 : 1;
    return 0;
  }
  // 旧 localStorage 快照可能既无 date_key 也无 revision，只要 daily 末日不是今天同样视为跨天过期。
  function isUsageAnalyticsStaleDay(an, todayKey = getTodayDateKeyCn()) {
    if (!an || typeof an !== 'object') return false;
    const dateKey = usageAnalyticsDateKey(an, todayKey);
    if (dateKey && dateKey !== todayKey) return true;
    return false;
  }
  // 判断旧归档 candidate 相对最新参考 reference 是否新鲜同源。
  function isUsageAnalyticsCompatible(candidate, reference, todayKey = getTodayDateKeyCn()) {
    if (!candidate || typeof candidate !== 'object') return false;
    if (!reference || typeof reference !== 'object') return true;
    if (isUsageAnalyticsStaleDay(candidate, todayKey)) return false;
    const candKey = usageAnalyticsDateKey(candidate, todayKey);
    const refKey = usageAnalyticsDateKey(reference, todayKey);
    if (candKey && refKey && candKey !== refKey) return false;
    const candRev = parseUsageRevision(candidate.revision);
    const refRev = parseUsageRevision(reference.revision);
    if (refRev) {
      if (!candRev || compareUsageRevision(candRev, refRev) < 0) return false;
    } else if (!candRev) {
      // 双方均无 revision 时只能靠同日末日桶核对是否发生漂移。
      const candLast = Array.isArray(candidate.daily) && candidate.daily.length ? candidate.daily.at(-1) : null;
      const refLast = Array.isArray(reference.daily) && reference.daily.length ? reference.daily.at(-1) : null;
      if (candKey && refKey && candKey === refKey && candLast && refLast) {
        const drifted = ['tokens', 'turns', 'cost_usd'].some(field =>
          positive(candLast[field]) !== positive(refLast[field]));
        if (drifted) return false;
      }
    }
    return true;
  }
  function usageDateKeysCn(days, todayKey = getTodayDateKeyCn()) {
    const count = Math.max(1, Number(days) === 30 ? 30 : 7);
    const keys = [];
    for (let i = count - 1; i >= 0; i -= 1) keys.push(shiftUsageDateKeyCn(todayKey, -i));
    return keys;
  }
  function usageRateNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }
  function usageBillingMetaFromRow(row) {
    const src = row && typeof row === 'object' ? row : {};
    return {
      billing: String(src.billing ?? '').trim(),
      rate: usageRateNumber(src.rate),
      limited_free: src.limited_free === true,
      rate_tag: String(src.rate_tag ?? '').trim(),
    };
  }
  function mergeUsageBillingMeta(target, source) {
    if (!target || !source) return target;
    const src = usageBillingMetaFromRow(source);
    if (!target.billing && src.billing) target.billing = src.billing;
    if (target.rate == null && src.rate != null) target.rate = src.rate;
    if (!target.limited_free && src.limited_free) target.limited_free = true;
    if (!target.rate_tag && src.rate_tag) target.rate_tag = src.rate_tag;
    return target;
  }
  function normalizeUsageModels(models) {
    const map = new Map();
    for (const item of Array.isArray(models) ? models : []) {
      if (!item || typeof item !== 'object') continue;
      const model = String(item.model ?? item.name ?? '').trim() || '默认';
      const input = positive(item.input_tokens);
      const cached = positive(item.cached_tokens);
      const output = positive(item.output_tokens);
      const reasoning = positive(item.reasoning_tokens);
      const total = positive(item.total_tokens ?? item.tokens) || (input + output);
      const calls = positive(item.calls ?? item.turns ?? item.turn_count);
      const cost = positive(item.cost_usd);
      const meta = usageBillingMetaFromRow(item);
      const slot = map.get(model);
      if (slot) {
        slot.input_tokens += input;
        slot.cached_tokens += cached;
        slot.output_tokens += output;
        slot.reasoning_tokens += reasoning;
        slot.total_tokens += total;
        slot.calls += calls;
        slot.cost_usd += cost;
        mergeUsageBillingMeta(slot, meta);
      } else {
        map.set(model, {model, input_tokens: input, cached_tokens: cached, output_tokens: output, reasoning_tokens: reasoning, total_tokens: total, calls, cost_usd: cost, ...meta});
      }
    }
    return [...map.values()]
      .map(item => ({...item, cost_usd: Number(item.cost_usd.toFixed(6))}))
      .sort((a, b) => (b.total_tokens - a.total_tokens) || a.model.localeCompare(b.model));
  }
  // 统计某引擎已知账号数：综合配额卡、账号配额缓存与账号组，供单账号回退判定使用。
  function usageEngineKnownAccountCount(engine) {
    const target = String(engine || '').trim();
    if (!target) return 0;
    const match = value => {
      const e = String(value || '').trim();
      return e === target || (uiWorkbuddyFamily(e) && uiWorkbuddyFamily(target));
    };
    let max = 0;
    const cards = Array.isArray(state.usageCache?.quotas) ? state.usageCache.quotas : [];
    for (const card of cards) {
      if (!card || !match(card.engine)) continue;
      if (Number.isFinite(Number(card.account_count))) max = Math.max(max, Number(card.account_count));
      if (Array.isArray(card.accounts_quotas)) max = Math.max(max, card.accounts_quotas.length);
    }
    for (const [eng, bucket] of Object.entries(state.accountQuotas || {})) {
      if (!match(eng)) continue;
      if (Array.isArray(bucket?.accounts)) max = Math.max(max, bucket.accounts.length);
    }
    const group = typeof engineGroup === 'function' ? engineGroup(target) : null;
    if (Array.isArray(group?.items)) max = Math.max(max, group.items.length);
    return max;
  }
  function findUsageAccountRowInDay(day, engine, accountId) {
    const rows = Array.isArray(day?.by_account) ? day.by_account.filter(Boolean) : [];
    if (!rows.length) return null;
    const targetEngine = String(engine || '').trim();
    const targetId = String(accountId || '').trim();
    let pool = rows.filter(row => String(row.engine || '').trim() === targetEngine);
    if (!pool.length && uiWorkbuddyFamily(targetEngine)) {
      pool = rows.filter(row => uiWorkbuddyFamily(String(row.engine || '').trim()));
    }
    if (!pool.length) return null;
    const rowId = row => String(row?.account_id ?? '').trim();
    const isUntracked = id => id === '' || id === 'default' || id === '__untracked__';
    // 1) 精确 account_id 优先，任何情况下都不被回退逻辑覆盖。
    if (targetId) {
      const exact = pool.find(row => rowId(row) === targetId);
      if (exact) return exact;
    }
    const knownAccountCount = usageEngineKnownAccountCount(targetEngine);
    const concreteIds = [...new Set(pool.map(rowId).filter(id => id && !isUntracked(id)))];
    const multiAccount = knownAccountCount > 1 || concreteIds.length > 1;
    // 2) default 仅在单账号且未归属其他具体账号时匹配空 account_id 或 __untracked__。
    if (targetId === 'default' && !multiAccount && !concreteIds.length) {
      const untracked = pool.find(row => rowId(row) === '' || rowId(row) === '__untracked__');
      if (untracked) return untracked;
    }
    if (targetId) {
      const byName = pool.find(row => String(row.account_name ?? '').trim() === targetId);
      if (byName) return byName;
    }
    // 3) 单账号容错回退：多账号引擎或记录已明确归属其他具体账号时，严禁 pool.length===1 串号。
    if (multiAccount) return null;
    if (targetId) {
      if (pool.length === 1 && isUntracked(rowId(pool[0]))) return pool[0];
      return null;
    }
    const untracked = pool.find(row => isUntracked(rowId(row)));
    if (untracked) return untracked;
    return pool.length === 1 ? pool[0] : null;
  }
  function usageSeriesRowToUsage(day, row, dateKey) {
    const models = normalizeUsageModels(row?.models || []);
    const total = positive(row?.total_tokens ?? row?.tokens) || models.reduce((sum, item) => sum + item.total_tokens, 0);
    const calls = positive(row?.calls ?? row?.turns ?? models.reduce((sum, item) => sum + item.calls, 0));
    const cost = row?.cost_usd != null ? positive(row.cost_usd) : models.reduce((sum, item) => sum + item.cost_usd, 0);
    return {
      dateKey,
      date: dateKey.slice(5),
      total_tokens: total,
      cost_usd: cost,
      calls,
      input_tokens: positive(row?.input_tokens ?? models.reduce((sum, item) => sum + item.input_tokens, 0)),
      cached_tokens: positive(row?.cached_tokens ?? models.reduce((sum, item) => sum + item.cached_tokens, 0)),
      output_tokens: positive(row?.output_tokens ?? models.reduce((sum, item) => sum + item.output_tokens, 0)),
      reasoning_tokens: positive(row?.reasoning_tokens ?? models.reduce((sum, item) => sum + item.reasoning_tokens, 0)),
      models,
    };
  }
  function getAccountDailySeries(data, engine, accountId, days = state.usageDays) {
    const targetDays = usageAnalyticsWindowDays(currentUsageAnalytics(data), days);
    const todayKey = getTodayDateKeyCn();
    const keys = usageDateKeysCn(targetDays, todayKey);
    const an = currentUsageAnalytics(data);
    const dailyMap = new Map();
    for (const day of Array.isArray(an?.daily) ? an.daily : []) {
      const key = normalizeUsageDayKey(day?.date, todayKey);
      if (key) dailyMap.set(key, day);
    }
    return keys.map(dateKey => {
      const day = dailyMap.get(dateKey) || null;
      const row = day ? findUsageAccountRowInDay(day, engine, accountId) : null;
      return usageSeriesRowToUsage(day, row, dateKey);
    });
  }
  function getAccountDayUsage(data, engine, accountId, dateKey) {
    const todayKey = getTodayDateKeyCn();
    const key = normalizeUsageDayKey(dateKey, todayKey) || todayKey;
    const an = currentUsageAnalytics(data);
    const day = (Array.isArray(an?.daily) ? an.daily : []).find(item => normalizeUsageDayKey(item?.date, todayKey) === key) || null;
    const row = day ? findUsageAccountRowInDay(day, engine, accountId) : null;
    return usageSeriesRowToUsage(day, row, key);
  }
  // 同屏「今日」统一口径：全局栏、Hero 卡与引擎组头共用同一今日桶与回退链。
  function findUsageTodayDay(data, todayKey = getTodayDateKeyCn()) {
    const an = currentUsageAnalytics(data);
    const daily = Array.isArray(an?.daily) ? an.daily : [];
    return daily.find(day => normalizeUsageDayKey(day?.date, todayKey) === todayKey) || null;
  }
  function resolveUsageTodayTokens(data, todayKey = getTodayDateKeyCn()) {
    const an = currentUsageAnalytics(data);
    const daily = Array.isArray(an?.daily) ? an.daily : [];
    const todayDay = findUsageTodayDay(data, todayKey);
    // 有每日明细却找不到今日桶时今日消耗就是 0，绝不回读 totals.today_tokens 制造矛盾。
    if (daily.length && !todayDay) return 0;
    const totals = an?.totals || {};
    const candidates = [positive(totals.today_tokens), positive(todayDay?.tokens)];
    if (todayDay && Array.isArray(todayDay.by_account)) {
      candidates.push(todayDay.by_account.reduce((sum, row) => sum + positive(row?.total_tokens ?? row?.tokens), 0));
    }
    return Math.max(0, ...candidates);
  }
  function resolveUsageEngineTodayTokens(data, engine, accounts = [], todayKey = getTodayDateKeyCn()) {
    const an = currentUsageAnalytics(data);
    const daily = Array.isArray(an?.daily) ? an.daily : [];
    const todayDay = findUsageTodayDay(data, todayKey);
    // 有每日明细却缺今日桶时引擎今日消耗同样归零，不再回读 by_engine.today_tokens。
    if (daily.length && !todayDay) return 0;
    const targetEngine = String(engine || '').trim();
    const matchEngine = value => {
      const e = String(value || '').trim();
      return e === targetEngine || (uiWorkbuddyFamily(e) && uiWorkbuddyFamily(targetEngine));
    };
    const candidates = [];
    const byEngine = (Array.isArray(an?.by_engine) ? an.by_engine : []).find(row => row && matchEngine(row.engine));
    if (byEngine && byEngine.today_tokens != null && Number.isFinite(Number(byEngine.today_tokens))) {
      candidates.push(positive(byEngine.today_tokens));
    }
    if (todayDay) {
      const dayEngineRow = (Array.isArray(todayDay.by_engine) ? todayDay.by_engine : []).find(row => row && matchEngine(row.engine));
      if (dayEngineRow) {
        const raw = dayEngineRow.tokens ?? dayEngineRow.total_tokens;
        if (raw != null && Number.isFinite(Number(raw))) candidates.push(positive(raw));
      }
    }
    let accountSum = 0;
    let hasAccount = false;
    for (const acct of Array.isArray(accounts) ? accounts : []) {
      if (acct?.logged_in !== true) continue;
      hasAccount = true;
      accountSum += getAccountDayUsage(data, engine, workbenchAccountId(acct), todayKey).total_tokens;
    }
    if (hasAccount) candidates.push(accountSum);
    return candidates.length ? Math.max(0, ...candidates) : 0;
  }
  function getAccountRangeUsage(data, engine, accountId, days = state.usageDays) {
    const targetDays = usageAnalyticsWindowDays(currentUsageAnalytics(data), days);
    const series = getAccountDailySeries(data, engine, accountId, targetDays);
    const modelMap = new Map();
    let totalTokens = 0, costUsd = 0, calls = 0, inputTokens = 0, cachedTokens = 0, outputTokens = 0, reasoningTokens = 0;
    for (const day of series) {
      totalTokens += positive(day.total_tokens);
      costUsd += positive(day.cost_usd);
      calls += positive(day.calls);
      inputTokens += positive(day.input_tokens);
      cachedTokens += positive(day.cached_tokens);
      outputTokens += positive(day.output_tokens);
      reasoningTokens += positive(day.reasoning_tokens);
      for (const model of day.models || []) {
        const slot = modelMap.get(model.model);
        if (slot) {
          slot.input_tokens += positive(model.input_tokens);
          slot.cached_tokens += positive(model.cached_tokens);
          slot.output_tokens += positive(model.output_tokens);
          slot.reasoning_tokens += positive(model.reasoning_tokens);
          slot.total_tokens += positive(model.total_tokens);
          slot.calls += positive(model.calls);
          slot.cost_usd += positive(model.cost_usd);
          mergeUsageBillingMeta(slot, model);
        } else {
          modelMap.set(model.model, {...model});
        }
      }
    }
    const models = [...modelMap.values()]
      .map(item => ({...item, cost_usd: Number(positive(item.cost_usd).toFixed(6))}))
      .sort((a, b) => (b.total_tokens - a.total_tokens) || a.model.localeCompare(b.model));
    return {
      days: targetDays,
      total_tokens: totalTokens,
      cost_usd: Number(costUsd.toFixed(6)),
      calls,
      input_tokens: inputTokens,
      cached_tokens: cachedTokens,
      output_tokens: outputTokens,
      reasoning_tokens: reasoningTokens,
      models,
      series,
    };
  }
  // 当前周期消耗最高的 4 个模型固定使用 --usage-seg-1..4，其余统一归入 --usage-seg-5。
  function buildModelColorMap(models) {
    const sorted = [...(Array.isArray(models) ? models : [])]
      .sort((a, b) => (positive(b?.total_tokens ?? b?.tokens) - positive(a?.total_tokens ?? a?.tokens)) || String(a?.model || '').localeCompare(String(b?.model || '')));
    const map = new Map();
    sorted.forEach((item, index) => {
      const model = String(item?.model ?? item?.name ?? '').trim() || '默认';
      if (!map.has(model)) map.set(model, index < 4 ? `var(--usage-seg-${index + 1})` : 'var(--usage-seg-5)');
    });
    return map;
  }
  function usageModelColor(model, colorMap) {
    const key = String(model ?? '').trim() || '默认';
    return colorMap?.get?.(key) || 'var(--usage-seg-5)';
  }
  function workbenchAccountId(acct) {
    return String(acct?.account_id ?? acct?.id ?? '').trim() || 'default';
  }
  function safeEngineIcon(engine) {
    try { return typeof iconForEngine === 'function' ? iconForEngine(engine) : ''; } catch (_) { return ''; }
  }
  function workbenchAccountDisplayName(engine, acct) {
    if (!acct) return '';
    const rawId = String(acct.account_id ?? '').trim();
    const direct = String(acct.account_label || acct.account_name || acct.account || '').trim();
    if (typeof accountName === 'function' && rawId) {
      try {
        const live = String(accountName(engine, rawId) ?? '').trim();
        if (live && live !== rawId && !/^[a-f0-9]{32}$/i.test(live)) return live;
      } catch (_) {}
    }
    if (direct && direct !== '默认账号') return direct;
    return direct || rawId || '默认账号';
  }
  function getWorkbenchProviders(data) {
    const list = data?.custom_providers || state.customProviders || [];
    return (Array.isArray(list) ? list : []).filter(p => p && p.has_key);
  }
  function buildUsageWorkbenchModel(data) {
    const quotas = Array.isArray(data?.quotas) ? data.quotas.filter(Boolean) : [];
    const providers = getWorkbenchProviders(data);
    const uninstalledEngines = new Set((state.engines || []).filter(e => e && e.installed === false).map(e => e.id));
    const engineEntries = [];
    for (const q of quotas) {
      if (!q || !q.engine) continue;
      const engine = String(q.engine);
      const uninstalled = q.installed === false || uninstalledEngines.has(engine);
      if (uninstalled && q.logged_in !== true && q.is_gateway_binding !== true) continue;
      const cachedAccounts = state.accountQuotas?.[engine]?.accounts;
      let rawAccounts = [];
      if (Array.isArray(cachedAccounts) && cachedAccounts.length) rawAccounts = cachedAccounts;
      else if (Array.isArray(q.accounts_quotas) && q.accounts_quotas.length) rawAccounts = q.accounts_quotas;
      let accounts;
      if (rawAccounts.length > 1) {
        accounts = rawAccounts.filter(Boolean).map(acct => {
          const merged = {...q, ...acct, engine};
          // 仅活跃账号可继承卡级 429 标记；非活跃账号自身未显式下发时清零，避免整卡限流串号。
          const isActiveAcct = merged.is_active === true;
          if (!Object.prototype.hasOwnProperty.call(acct, 'rate_limited')) merged.rate_limited = isActiveAcct ? q.rate_limited === true : false;
          if (!Object.prototype.hasOwnProperty.call(acct, 'account_rate_limited')) merged.account_rate_limited = isActiveAcct ? q.account_rate_limited === true : false;
          if (!Object.prototype.hasOwnProperty.call(acct, 'partial_rate_limited')) merged.partial_rate_limited = isActiveAcct ? q.partial_rate_limited === true : false;
          return merged;
        });
      } else if (rawAccounts.length === 1) {
        accounts = [{...q, ...rawAccounts[0], engine, is_active: rawAccounts[0].is_active !== undefined ? rawAccounts[0].is_active : true}];
      } else {
        const activeId = String(q.active_account_id || q.account_id || (typeof engineGroup === 'function' ? engineGroup(engine)?.active : '') || 'default').trim() || 'default';
        accounts = [{
          ...q,
          engine,
          account_id: activeId,
          account_label: q.account_label || q.account || q.account_name || '',
          account: q.account || '',
          is_active: true,
        }];
      }
      // 账号组已加载但配额子列表缺失时补齐账号目录，避免左侧目录漏号。
      const group = typeof engineGroup === 'function' ? engineGroup(engine) : null;
      if (group && Array.isArray(group.items) && group.items.length) {
        const existingIds = new Set(accounts.map(acct => workbenchAccountId(acct)));
        for (const item of group.items) {
          if (!item || !item.id) continue;
          const id = String(item.id).trim() || 'default';
          if (existingIds.has(id)) continue;
          const activeId = String(group.active || q.active_account_id || '').trim();
          accounts.push({
            ...q,
            engine,
            account_id: id,
            account_label: item.name || item.label || id,
            is_active: id === activeId,
            logged_in: item.logged_in !== undefined ? item.logged_in === true : (q.logged_in === true && id === activeId),
            windows: id === activeId ? q.windows : undefined,
            credits_total: id === activeId ? q.credits_total : undefined,
            credits: id === activeId ? q.credits : undefined,
            checkin: id === activeId ? q.checkin : undefined,
            cooldowns: id === activeId ? q.cooldowns : [],
            // 非活跃账号严禁通过 ...q 继承卡级 429 标记，显式清零避免伪造「当前账号」占位限流。
            rate_limited: id === activeId ? q.rate_limited === true : false,
            account_rate_limited: id === activeId ? q.account_rate_limited === true : false,
            partial_rate_limited: id === activeId ? q.partial_rate_limited === true : false,
          });
          existingIds.add(id);
        }
      }
      accounts = accounts.map(acct => {
        const normalizedId = workbenchAccountId(acct);
        const inferredLogged = acct.logged_in === true
          || (acct.logged_in === undefined && q.logged_in !== false && (q.logged_in === true || acct.is_active || (Array.isArray(acct.windows) && acct.windows.length > 0) || acct.credits_total != null));
        return {...acct, engine, account_id: normalizedId, logged_in: inferredLogged};
      });
      accounts = sortWorkbenchAccounts(accounts, engine);
      engineEntries.push({engine, quota: q, accounts});
    }
    // 固定引擎顺序：与「设置 → 模型与账号」一致，先取本机原生 CLI 顺序，再补齐 state.engines。
    const engineOrder = [];
    const pushEngineOrder = id => {
      const key = String(id ?? '').trim();
      if (key && !engineOrder.includes(key)) engineOrder.push(key);
    };
    if (typeof nativeCliEngines === 'function') {
      try {
        for (const row of (nativeCliEngines() || [])) pushEngineOrder(row?.id);
      } catch (_) {}
    }
    for (const row of (Array.isArray(state.engines) ? state.engines : [])) pushEngineOrder(row?.id);
    engineEntries.sort((a, b) => {
      const ra = engineOrder.indexOf(a.engine);
      const rb = engineOrder.indexOf(b.engine);
      const ka = ra >= 0 ? ra : engineOrder.length;
      const kb = rb >= 0 ? rb : engineOrder.length;
      if (ka !== kb) return ka - kb;
      return quotas.indexOf(a.quota) - quotas.indexOf(b.quota);
    });
    const loggedInAccounts = [];
    const loggedOutAccounts = [];
    for (const entry of engineEntries) {
      for (const acct of entry.accounts) {
        const row = {engine: entry.engine, quota: entry.quota, acct};
        if (acct.logged_in === true) loggedInAccounts.push(row);
        else loggedOutAccounts.push(row);
      }
    }
    return {quotas, providers, engineEntries, loggedInAccounts, loggedOutAccounts};
  }
  function findWorkbenchAccount(data, engine, accountId, model = null) {
    if (!data) return null;
    const built = model || buildUsageWorkbenchModel(data);
    const targetEngine = String(engine || '').trim();
    let entry = built.engineEntries.find(item => item.engine === targetEngine);
    if (!entry && uiWorkbuddyFamily(targetEngine)) {
      entry = built.engineEntries.find(item => uiWorkbuddyFamily(item.engine));
    }
    if (!entry) return null;
    const target = String(accountId ?? '').trim();
    let acct = null;
    if (target) {
      acct = entry.accounts.find(item => workbenchAccountId(item) === target || String(item.account_id ?? '').trim() === target);
    }
    if (!acct && !target) acct = entry.accounts.find(item => item.is_active) || entry.accounts[0];
    if (!acct && entry.accounts.length === 1) acct = entry.accounts[0];
    if (!acct) acct = entry.accounts.find(item => item.is_active) || entry.accounts[0];
    if (!acct) return null;
    return {entry, acct};
  }
  function resolveUsageSelection(data = state.usageCache, model = null) {
    const sel = state.usageSelection && typeof state.usageSelection === 'object' ? state.usageSelection : {kind: 'overview'};
    if (sel.kind === 'account') {
      const engine = String(sel.engine || '').trim();
      if (!engine) return {kind: 'overview'};
      if (!data) return {kind: 'account', engine, accountId: String(sel.accountId ?? '').trim()};
      const built = model || buildUsageWorkbenchModel(data);
      const entry = built.engineEntries.find(item => item.engine === engine) || built.engineEntries.find(item => uiWorkbuddyFamily(item.engine) && uiWorkbuddyFamily(engine));
      if (!entry) return {kind: 'overview'};
      const found = findWorkbenchAccount(data, entry.engine, sel.accountId, built);
      const acct = found?.acct || entry.accounts.find(item => item.is_active) || entry.accounts[0];
      if (!acct) return {kind: 'overview'};
      return {kind: 'account', engine: entry.engine, accountId: workbenchAccountId(acct)};
    }
    if (sel.kind === 'provider' || sel.kind === 'gateway') {
      state.usageSelection = {kind: 'overview'};
      return {kind: 'overview'};
    }
    return {kind: 'overview'};
  }
  function usageSelectionValue(selection) {
    if (!selection || selection.kind === 'overview') return 'overview';
    if (selection.kind === 'account') return `account:${selection.engine || ''}:${selection.accountId || ''}`;
    if (selection.kind === 'provider') return `provider:${selection.id || ''}`;
    if (selection.kind === 'gateway') return 'gateway:discover';
    return 'overview';
  }
  function selectionMatchesUsage(selection, value) {
    const raw = String(value || '').trim();
    if (!selection || selection.kind === 'overview') return raw === 'overview';
    if (selection.kind === 'account') return raw === `account:${selection.engine || ''}:${selection.accountId || ''}`;
    if (selection.kind === 'provider') return raw === `provider:${selection.id || ''}`;
    if (selection.kind === 'gateway') return raw === 'gateway:discover';
    return false;
  }
  function usageSelectionTitle(selection, model = null) {
    if (!selection || selection.kind === 'overview') return '焦点总览与趋势';
    if (selection.kind === 'account') {
      const engine = selection.engine || '';
      const found = state.usageCache ? findWorkbenchAccount(state.usageCache, engine, selection.accountId, model) : null;
      const name = found ? workbenchAccountDisplayName(engine, found.acct) : (selection.accountId || '账号');
      return `${cleanEngineTitle(engine)} · ${name}`;
    }
    if (selection.kind === 'provider') {
      const p = getWorkbenchProviders(state.usageCache).find(item => String(item.id) === String(selection.id));
      return p ? (p.name || p.id) : 'API 渠道';
    }
    if (selection.kind === 'gateway') return '本机网关与中转';
    return '用量与配额';
  }
  function isUsageMobileLayout() {
    if (typeof window === 'undefined') return false;
    try {
      if (typeof window.matchMedia === 'function') {
        const mq = window.matchMedia('(max-width: 860px)');
        if (mq && typeof mq.matches === 'boolean') return mq.matches;
      }
    } catch (_) {}
    const width = Number(window.innerWidth || 0);
    return width > 0 && width <= 860;
  }
  let usageBreakpointGuardReady = false;
  let usageBreakpointWasNarrow = false;
  function syncUsageBreakpointLayout() {
    if (typeof window === 'undefined') return;
    const narrow = isUsageMobileLayout();
    const wasNarrow = usageBreakpointWasNarrow;
    usageBreakpointWasNarrow = narrow;
    if (narrow === wasNarrow) return;
    const root = usageBody()?.querySelector?.('[data-usage-workbench]');
    if (!root) return;
    // 宽→窄与窄→宽都按当前断点重绘主详情/抽屉内容；切回桌面时收起移动抽屉状态。
    state.usageMobileDetailOpen = false;
    updateUsageDetailDom({resetScroll: false});
  }
  function installUsageBreakpointGuard() {
    if (usageBreakpointGuardReady || typeof window === 'undefined') return;
    usageBreakpointGuardReady = true;
    try {
      usageBreakpointWasNarrow = isUsageMobileLayout();
      if (typeof window.matchMedia === 'function') {
        const mq = window.matchMedia('(max-width: 860px)');
        if (mq) {
          const onChange = () => syncUsageBreakpointLayout();
          if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
          else if (typeof mq.addListener === 'function') mq.addListener(onChange);
        }
      }
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('resize', () => syncUsageBreakpointLayout(), {passive: true});
      }
    } catch (_) {}
  }
  let usageSheetTouchBound = false;
  function installUsageMobileSwipeGuard() {
    if (usageSheetTouchBound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    usageSheetTouchBound = true;
    let tracking = null;
    const prefersReducedMotion = () => {
      try {
        return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          && Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      } catch (_) { return false; }
    };
    const touchY = ev => {
      const t = (ev?.touches && ev.touches[0]) || (ev?.changedTouches && ev.changedTouches[0]);
      if (!t) return null;
      const y = Number(t.clientY ?? t.pageY);
      return Number.isFinite(y) ? y : null;
    };
    const resetSheetStyle = sheet => {
      if (!sheet?.style) return;
      sheet.style.transition = '';
      sheet.style.transform = '';
    };
    document.addEventListener('touchstart', ev => {
      if (!ev || !ev.touches || ev.touches.length !== 1) { tracking = null; return; }
      const target = ev.target;
      const sheet = target && typeof target.closest === 'function' ? target.closest('.usage-mobile-sheet') : null;
      if (!sheet) { tracking = null; return; }
      const body = sheet.querySelector?.('.usage-mobile-sheet-body') || sheet.querySelector?.('[data-usage-mobile-body]');
      const inHead = Boolean(target.closest?.('.usage-mobile-head, .usage-sheet-handle, .usage-sheet-grip, .usage-mobile-sheet > header'));
      const atTop = !body || Number(body.scrollTop || 0) <= 0;
      if (!inHead && !atTop) { tracking = null; return; }
      const startY = touchY(ev);
      if (startY === null) { tracking = null; return; }
      tracking = {
        sheet, body, inHead,
        startY, lastY: startY, startTime: Date.now(),
        dragging: false, reduced: prefersReducedMotion(),
      };
    }, {passive: true});
    document.addEventListener('touchmove', ev => {
      if (!tracking || !ev || !ev.touches || ev.touches.length !== 1) return;
      if (!tracking.inHead && tracking.body && Number(tracking.body.scrollTop || 0) > 0) {
        resetSheetStyle(tracking.sheet);
        tracking = null;
        return;
      }
      const y = touchY(ev);
      if (y === null) return;
      const dy = y - tracking.startY;
      if (dy <= 0) {
        if (tracking.dragging) {
          tracking.dragging = false;
          resetSheetStyle(tracking.sheet);
        }
        return;
      }
      tracking.dragging = true;
      tracking.lastY = y;
      if (ev.cancelable && typeof ev.preventDefault === 'function') ev.preventDefault();
      if (!tracking.reduced && tracking.sheet?.style) {
        tracking.sheet.style.transition = 'none';
        tracking.sheet.style.transform = `translateY(${dy}px)`;
      }
    }, {passive: false});
    const finishTouch = ev => {
      if (!tracking) return;
      const current = tracking;
      tracking = null;
      const y = touchY(ev) ?? current.lastY;
      const dy = Math.max(0, y - current.startY);
      const elapsed = Math.max(1, Date.now() - current.startTime);
      const velocity = dy / elapsed;
      const shouldClose = dy > 72 || (dy > 24 && velocity > 0.55);
      resetSheetStyle(current.sheet);
      if (shouldClose) closeUsageMobileDrawer();
    };
    document.addEventListener('touchend', finishTouch, {passive: true});
    document.addEventListener('touchcancel', () => {
      if (!tracking) return;
      resetSheetStyle(tracking.sheet);
      tracking = null;
    }, {passive: true});
  }
  function installUsageResponsiveGuards() {
    installUsageBreakpointGuard();
    installUsageMobileSwipeGuard();
  }
  function accountPriorityRank(acct) {
    if (!acct) return 9;
    if (acct.is_active) return 0;
    if (isAccountRateLimited(acct) || accountQuotaIssue(acct)) return 1;
    const ck = acct.checkin;
    if (ck && uiCheckinSupported(acct.engine) && ck.active !== false && !ck.today_checked_in) return 2;
    return 3;
  }
  function sortWorkbenchAccounts(accounts, engine = '') {
    const list = Array.isArray(accounts) ? accounts : [];
    if (list.length < 2) return [...list];
    const resolvedEngine = String(engine || list[0]?.engine || '').trim();
    const group = typeof engineGroup === 'function' && resolvedEngine ? engineGroup(resolvedEngine) : null;
    const items = Array.isArray(group?.items) ? group.items : [];
    if (!items.length) return [...list];
    const rank = new Map();
    for (const item of items) {
      const id = String(item?.id ?? '').trim();
      if (id && !rank.has(id)) rank.set(id, rank.size);
    }
    if (!rank.size) return [...list];
    const fallbackRank = rank.size;
    return list
      .map((acct, index) => {
        const id = workbenchAccountId(acct);
        return {acct, index, key: rank.has(id) ? rank.get(id) : fallbackRank};
      })
      .sort((a, b) => (a.key - b.key) || (a.index - b.index))
      .map(row => row.acct);
  }
  function nearestQuotaResetSummary(wins) {
    const dated = (Array.isArray(wins) ? wins : []).map(win => ({win, ms: quotaResetTimestamp(win)}))
      .filter(item => item.ms !== null).sort((a, b) => a.ms - b.ms);
    const hit = dated[0];
    return hit ? {text: formatQuotaResetShortSummary(hit.win, false), title: formatQuotaResetFullTitle(hit.win)} : {text: '', title: ''};
  }
  function accountQuotaSnapshot(engine, q, acct, providers = null) {
    if (!acct || acct.logged_in === false) return {hasQuota: false, text: '未登录', pct: null, tone: 'is-muted', label: ''};
    const binding = accountProviderContext(acct, providers);
    if (binding) {
      const {provider, live, budget, pid} = binding;
      const base = {hasQuota: true, pct: null, tone: 'is-ok', label: '渠道余额', provider, providerId: pid, exhausted: false, lowBalance: false};
      if (live?.ok === false) return {...base, tone: 'is-warn', text: '余额查询失败', heroText: '余额查询失败', title: live.error || '余额查询失败'};
      if (live?.ok === true) {
        if (live.unlimited) return {...base, text: `已用 ${live.used_text ?? '—'}`, heroText: '不限额', title: `渠道已用 ${live.used_text ?? '—'}${live.updated_at ? ` · ${formatQuotaUpdatedAt(live.updated_at)}` : ''}`};
        const pct = remoteQuotaRemainingPct(live);
        const health = balanceHealth(live.remaining, pct, {currency: live.currency, remainingText: live.remaining_text, total: live.total, card: {...(provider || {}), ...live}});
        const balanceOnly = live.balance_only === true || String(live.mode || '').trim().toLowerCase() === 'balance' || pct === null;
        const money = live.remaining_text ?? (live.remaining != null ? `${live.currency === 'CNY' ? '¥' : live.currency === 'USD' ? '$' : ''}${Number(live.remaining).toLocaleString('en-US', {maximumFractionDigits: 2})}` : '—');
        const updated = live.updated_at ? formatQuotaUpdatedAt(live.updated_at) : '';
        const heroText = health.exhausted ? '已用完' : health.lowBalance ? '余额偏低' : balanceOnly ? money : `余 ${money}`;
        const title = [`剩余 ${money}`, `总额 ${live.total_text ?? '—'}`, `已用 ${live.used_text ?? '—'}`, live.currency ? `币种 ${live.currency}` : '', updated].filter(Boolean).join(' · ');
        if (balanceOnly) return {...base, ...health, text: health.exhausted ? '渠道余额已用完' : health.lowBalance ? '余额偏低 · 渠道实时余额' : '渠道实时余额', heroText, title};
        const period = live.period_label || ({total: '累计', all: '累计', daily: '每日', weekly: '每周', monthly: '每月'}[String(live.period_key || '').toLowerCase()] || '额度');
        const stateText = health.exhausted ? '已用完' : health.lowBalance ? '余额偏低' : `剩余 ${Number(pct.toFixed(1))}%`;
        return {...base, pct, ...health, text: `${period} · ${stateText}`, heroText, title};
      }
      const limits = [['daily', '每日预算'], ['total', '累计预算']].map(([scope, label]) => ({scope, label, limit: parseQuotaNum(budget?.[`${scope}_limit_usd`])}))
        .filter(item => item.limit !== null && item.limit > 0);
      const local = limits[0];
      if (local) {
        const remaining = parseQuotaNum(budget?.[`${local.scope}_remaining_usd`]);
        const usedPct = parseQuotaNum(budget?.[`${local.scope}_used_pct`]);
        const pct = remaining !== null ? quotaClampPct(remaining * 100 / local.limit) : usedPct !== null ? quotaClampPct(100 - usedPct) : null;
        const money = remaining !== null ? usageMoney(remaining).replace(/<[^>]+>/g, '') : '—';
        const health = balanceHealth(remaining, pct, {total: local.limit, card: provider});
        return {...base, pct, ...health, text: `${local.label}${health.exhausted ? ' · 已用完' : health.lowBalance ? ' · 余额偏低' : pct === null ? '' : ` · 剩余 ${fmtFocusPct(pct)}%`}`,
          heroText: health.exhausted ? '已用完' : health.lowBalance ? '余额偏低' : `预算余 ${money}`, title: `${local.label}剩余 ${money} / 总额 ${Number(local.limit).toLocaleString('en-US', {maximumFractionDigits: 2})}`};
      }
      const wins = normalizeQuotaWindows(engine, Array.isArray(acct.windows) ? acct.windows : (Array.isArray(q?.windows) ? q.windows : []));
      const valueText = String(wins[0]?.value_text || '').trim();
      const amount = valueText.match(/剩余\s*([¥￥$€£]?\s*[\d,]+(?:\.\d+)?)/)?.[1] || valueText.match(/[¥￥$€£]\s*[\d,]+(?:\.\d+)?/)?.[0] || '';
      if (amount) {
        const numeric = parseQuotaNum(amount);
        const pctMatch = valueText.match(/(\d+(?:\.\d+)?)\s*%/);
        const health = balanceHealth(numeric, pctMatch ? Number(pctMatch[1]) : null, {remainingText: amount, card: provider});
        return {...base, ...health, text: health.exhausted ? '渠道余额已用完' : health.lowBalance ? '余额偏低 · 渠道额度' : '渠道额度',
          heroText: health.exhausted ? '已用完' : health.lowBalance ? '余额偏低' : `余 ${amount.trim()}`, title: valueText};
      }
      return {...base, hasQuota: false, text: '待查余额', heroText: '', title: '尚未获取绑定渠道余额'};
    }
    if (isWorkbuddyIntlFree(engine, acct)) {
      const nums = freeQuotaNumbers(acct);
      if (!isWorkbuddyFreeQuotaKnown(acct)) return {hasQuota: false, text: '限额未知', pct: null, tone: 'is-muted', label: '周期额度'};
      const remain = nums.remain != null ? fmtFocusCredit(nums.remain) : (nums.total != null && nums.used != null ? fmtFocusCredit(Math.max(0, nums.total - nums.used)) : '—');
      let pct = nums.pct != null ? Math.max(0, 100 - nums.pct) : null;
      if (pct == null && nums.total != null && nums.total > 0 && nums.remain != null) pct = Math.max(0, Math.min(100, nums.remain * 100 / nums.total));
      const tone = pct != null ? quotaRemainingTone(pct) : 'is-muted';
      return {hasQuota: true, text: `周期额度 ${remain}`, pct, tone, label: '周期额度', exhausted: pct !== null && pct <= 10};
    }
    const mode = String(acct.display_mode || acct.billing_mode || acct.quota_mode || '');
    const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
    const creditsMode = mode === 'credits' || avail !== null || (uiWorkbuddyFamily(engine) && mode !== 'free_quota' && !(Array.isArray(acct.windows) && acct.windows.length));
    if (creditsMode) {
      if (avail === null) return {hasQuota: false, text: '积分待刷新', pct: null, tone: 'is-muted', label: '可用积分'};
      const cap = parseQuotaNum(acct.credits_capacity);
      let remPct = quotaCreditsRemainingPct(acct);
      if (remPct == null && cap !== null && cap > 0) remPct = Math.max(0, Math.min(100, avail * 100 / cap));
      const exhausted = avail <= 0;
      const lowBalance = !exhausted && avail <= resolveLowCreditThreshold(acct);
      const tone = exhausted ? 'is-err' : lowBalance ? 'is-warn' : (remPct != null ? quotaRemainingTone(remPct, {longCycle: true, lowRemainingWarning: false}) : 'is-muted');
      const pendingCredit = acct.checkin && uiCheckinSupported(engine) && acct.checkin.active !== false && !acct.checkin.today_checked_in
        ? wbCheckinFallbackCredit(acct.checkin, engine) : 0;
      const stateText = exhausted ? '已用完' : lowBalance ? `积分偏低${pendingCredit ? ` · 可签到 +${pendingCredit}` : ''}` : '';
      return {hasQuota: true, text: `积分 ${fmtFocusCredit(avail)}${cap !== null ? `/${fmtFocusCredit(cap)}` : ''}${stateText ? ` · ${stateText}` : ''}`, pct: remPct, tone, label: '可用积分', exhausted, lowBalance};
    }
    const wins = normalizeQuotaWindows(engine, Array.isArray(acct.windows) ? acct.windows : (Array.isArray(q?.windows) ? q.windows : []));
    if (!Array.isArray(wins) || !wins.length) {
      const issue = accountQuotaIssue(acct);
      return {hasQuota: false, text: issue ? '额度异常' : '暂无额度', pct: null, tone: issue ? 'is-warn' : 'is-muted', label: '实时额度'};
    }
    let best = null;
    for (const win of wins) {
      if (!win) continue;
      let rem = win.used_pct != null && Number.isFinite(Number(win.used_pct)) ? quotaWindowRemainingPct(win) : null;
      if (rem == null && win.remaining_pct != null && Number.isFinite(Number(win.remaining_pct))) rem = quotaClampPct(win.remaining_pct);
      if (rem == null) continue;
      const tone = quotaRemainingTone(rem, {longCycle: isLongCycleQuotaWindow(win, false)});
      if (!best || rem < best.pct) best = {win, pct: rem, tone};
    }
    if (!best) return {hasQuota: false, text: '限额未知', pct: null, tone: 'is-muted', label: '实时额度'};
    const pctText = fmtFocusPct(best.pct);
    const label = shortQuotaWindowLabel(engine, best.win);
    const reset = nearestQuotaResetSummary(wins);
    const exhausted = best.pct <= 0 || (!isLongCycleQuotaWindow(best.win, false) && best.pct <= 10);
    return {hasQuota: true, text: `${label} 余 ${pctText}%`, pct: best.pct, tone: best.tone, label, exhausted, resetText: reset.text, resetTitle: reset.title};
  }
  function accountRowSubText(engine, q, acct, data) {
    const parts = [];
    const days = usageAnalyticsWindowDays(currentUsageAnalytics(data), state.usageDays);
    const range = getAccountRangeUsage(data, engine, workbenchAccountId(acct), days);
    const topModel = range.models[0];
    if (topModel) {
      const friendly = formatFriendlyModelName(topModel.model);
      parts.push(friendly.length > 16 ? `${friendly.slice(0, 15)}…` : friendly);
    }
    const cooldown = (Array.isArray(acct.cooldowns) ? acct.cooldowns.find(Boolean) : null) || (acct.rate_limited ? {is_429: true} : null);
    if (cooldown) {
      const remain = cooldownRemainingText(cooldown);
      if (remain) parts.push(remain);
    }
    const checkin = acct.checkin || (q?.checkin && acct.is_active ? q.checkin : null);
    if (checkin && uiCheckinSupported(engine) && checkin.active !== false && !checkin.today_checked_in) {
      parts.push(`待签+${wbCheckinFallbackCredit(checkin, engine)}`);
    }
    if (!parts.length) {
      if (acct.logged_in === false) parts.push('未登录');
      else if (acct.plan) parts.push(String(acct.plan));
      else parts.push('待命');
    }
    return parts.slice(0, 2).join(' / ');
  }
  function accountDotTone(engine, q, acct, loggedIn, snap) {
    if (!loggedIn) return 'is-muted';
    if (isAccountRateLimited(acct) || accountQuotaIssue(acct)) return 'is-warn';
    if (snap?.tone === 'is-err' || snap?.tone === 'is-warn') return 'is-warn';
    return 'is-ok';
  }
  function collectActiveCooldowns(data, model) {
    const list = [];
    const seen = new Set();
    const push = (cd, fallbackEngine = '', fallbackAccount = '') => {
      if (!cd || typeof cd !== 'object') return;
      const engine = String(cd.engine || fallbackEngine || '').trim();
      if (!engine) return;
      const accountId = String(cd.account_id ?? cd.account ?? fallbackAccount ?? '').trim();
      const key = `${engine}|${accountId}|${cd.model || ''}|${cd.until_iso || cd.until || ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push({...cd, engine, account_id: accountId});
    };
    if (Array.isArray(data?.active_cooldowns)) for (const cd of data.active_cooldowns) push(cd);
    for (const entry of model?.engineEntries || []) {
      const q = entry.quota;
      // 旧数据无冷却明细时仅兜底真实整号受限，不再伪造 {model:'当前账号'} 占位对象。
      if (q?.rate_limited && q?.partial_rate_limited !== true && !(Array.isArray(q.cooldowns) && q.cooldowns.length)) {
        push({engine: entry.engine, account_id: q.active_account_id || entry.accounts.find(a => a.is_active)?.account_id || '', is_429: true, scope: 'account', bucket: 'all', model: ''});
      }
      if (Array.isArray(q?.cooldowns) && entry.accounts.length <= 1) {
        for (const cd of q.cooldowns) push(cd, entry.engine, entry.accounts[0]?.account_id || '');
      }
      for (const acct of entry.accounts) {
        if (Array.isArray(acct.cooldowns)) for (const cd of acct.cooldowns) push(cd, entry.engine, acct.account_id);
        if (acct.rate_limited && acct.partial_rate_limited !== true && !(Array.isArray(acct.cooldowns) && acct.cooldowns.length)) {
          push({engine: entry.engine, account_id: acct.account_id, is_429: true, scope: 'account', bucket: 'all', model: ''}, entry.engine, acct.account_id);
        }
      }
    }
    const seconds = cd => cooldownRemainingSeconds(cd);
    return list.sort((a, b) => seconds(a) - seconds(b));
  }
  function collectAccountCooldowns(data, engine, q, acct) {
    const list = [];
    const seen = new Set();
    const push = cd => {
      if (!cd || typeof cd !== 'object') return;
      const key = `${cd.model || ''}|${cd.until_iso || cd.until || ''}|${cd.reason || ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push(cd);
    };
    const targetId = workbenchAccountId(acct);
    const matchesTarget = cd => {
      const cdAccount = String(cd?.account_id ?? cd?.account ?? '').trim();
      if (cdAccount) {
        return cdAccount === targetId || cdAccount === String(acct?.account_id ?? '').trim();
      }
      return Boolean(acct?.is_active) || !(Array.isArray(q?.accounts_quotas) && q.accounts_quotas.length > 1);
    };
    if (Array.isArray(acct?.cooldowns)) {
      for (const cd of acct.cooldowns) push(cd);
    } else if (Array.isArray(q?.cooldowns)) {
      for (const cd of q.cooldowns) {
        if (matchesTarget(cd)) push(cd);
      }
    }
    for (const cd of Array.isArray(data?.active_cooldowns) ? data.active_cooldowns : []) {
      if (!cd || typeof cd !== 'object') continue;
      const cdEngine = String(cd.engine || '').trim();
      if (cdEngine && cdEngine !== String(engine) && !(uiWorkbuddyFamily(cdEngine) && uiWorkbuddyFamily(engine))) continue;
      const cdAccount = String(cd.account_id ?? cd.account ?? '').trim();
      if (cdAccount && cdAccount !== targetId && cdAccount !== String(acct?.account_id ?? '').trim()) continue;
      push(cd);
    }
    return list;
  }
  // 紧凑折算次数：不足 1 次显示 <1 次，万次以内带千分位，过万折算为 54.7k 次。
  function formatApproxCallsShort(approxCalls, credits) {
    if (!(Number(credits) > 0)) return '0 次';
    if (!(approxCalls >= 1)) return '<1 次';
    if (approxCalls < 10000) return `${approxCalls.toLocaleString('en-US')} 次`;
    const k = (approxCalls / 1000).toFixed(1).replace(/\.0$/, '');
    return `${k}k 次`;
  }
  // 折算行模型名紧凑化：长品牌名简写为 DS，完整原名仍保留在 title 中，避免挤出核心倍率。
  function formatCompactCreditModelName(name) {
    const raw = String(name ?? '').trim();
    if (!raw) return '主力模型';
    return raw.replace(/\bDeepSeek\b/gi, 'DS').replace(/\s+/g, ' ').trim() || raw;
  }
  // 独立积分池收集器：按「引擎 + 站点」识别所有上报积分余额的账号，绝不跨池相加。
  // 供焦点 Hero 卡组与手机端顶栏摘要条共用，后续任意积分引擎接入积分字段即自动独立成池。
  function collectIndependentCreditPools(data, model) {
    const pools = [];
    const poolMap = new Map();
    const an = data ? currentUsageAnalytics(data) : {};
    const byAccountRows = Array.isArray(an?.by_account) ? an.by_account : [];
    for (const item of model?.loggedInAccounts || []) {
      const acct = item?.acct;
      if (!acct) continue;
      const snap = accountQuotaSnapshot(item.engine, item.quota, acct, model?.providers);
      // 跳过绑定自定义金额渠道的账号，以及国际站纯周期免费额度号。
      if (snap?.provider) continue;
      if (isWorkbuddyIntlFree(item.engine, acct)) continue;
      const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
      if (avail === null) continue;
      let poolKey = '';
      let poolEngine = item.engine;
      let poolSite = '';
      let poolLabel = '';
      let poolTitle = '';
      if (uiWorkbuddyFamily(item.engine)) {
        const isIntl = uiWorkbuddyIntl(item.engine)
          || String(acct.site || item.quota?.site || '').trim().toLowerCase() === 'international';
        poolKey = isIntl ? 'workbuddy_intl' : 'workbuddy';
        poolEngine = poolKey;
        poolSite = isIntl ? 'International' : 'China';
        poolLabel = isIntl ? 'WorkBuddy 国际 · 积分' : 'WorkBuddy 国内 · 积分';
        poolTitle = isIntl ? 'WorkBuddy 国际剩余积分' : 'WorkBuddy 国内剩余积分';
      } else {
        const rawSite = String(acct.site || item.quota?.site || '').trim();
        poolKey = rawSite ? `${item.engine}:${rawSite.toLowerCase()}` : item.engine;
        const baseTitle = cleanEngineTitle(item.engine) || item.quota?.name || item.engine;
        poolLabel = rawSite ? `${baseTitle} (${rawSite}) · 积分` : `${baseTitle} · 积分`;
        poolTitle = `${baseTitle} 剩余积分`;
      }
      let pool = poolMap.get(poolKey);
      if (!pool) {
        pool = {
          key: poolKey, engine: poolEngine, site: poolSite, label: poolLabel, title: poolTitle,
          credits: 0, cap: 0, accountCount: 0, blocked: 0, partial: 0, partialModels: [], pending: 0,
          mainAcct: null, mainEngine: '', mainEntry: null, accounts: [], rateHint: null, rateInfo: null,
        };
        poolMap.set(poolKey, pool);
        pools.push(pool);
      }
      // 每个池只累加本池内账号，严禁跨 poolKey 混加积分或容量。
      pool.credits += avail;
      pool.accountCount += 1;
      const cap = parseQuotaNum(acct.credits_capacity);
      if (cap !== null) pool.cap += cap;
      const cdState = getAccountCooldownState(acct, collectAccountCooldowns(data, item.engine, item.quota, acct));
      if (cdState.accountLimited || avail <= 0) pool.blocked += 1;
      else if (cdState.partialLimited) {
        pool.partial += 1;
        for (const m of cdState.modelTitles || []) {
          const key = String(m).toLowerCase();
          if (key && !pool.partialModels.some(existing => String(existing).toLowerCase() === key)) pool.partialModels.push(m);
        }
      }
      const ck = acct.checkin || (acct.is_active ? item.quota?.checkin : null);
      if (ck && uiCheckinSupported(item.engine) && ck.active !== false && !ck.today_checked_in) pool.pending += 1;
      if (!pool.mainAcct || acct.is_active) { pool.mainAcct = acct; pool.mainEngine = item.engine; pool.mainEntry = item; }
      pool.accounts.push({engine: String(item.engine || '').trim(), accountId: workbenchAccountId(acct)});
      // 优先读取后端挂载的同站点真实付费模型倍率提示。
      for (const hint of [item.quota?.credit_rate_hint, acct.credit_rate_hint]) {
        if (pool.rateHint || !hint || typeof hint !== 'object') continue;
        const rate = Number(hint.rate);
        if (!Number.isFinite(rate) || rate <= 0) continue;
        pool.rateHint = {model: String(hint.model ?? '').trim(), rate, rate_tag: String(hint.rate_tag ?? '').trim()};
      }
    }
    // 解析每池真实模型倍率并生成折算摘要；无倍率元数据时不渲染折算行，绝不臆造。
    for (const pool of pools) {
      let rateInfo = null;
      if (pool.rateHint) {
        rateInfo = {model: pool.rateHint.model, rate: pool.rateHint.rate, rateTag: pool.rateHint.rate_tag || `${pool.rateHint.rate}×`};
      } else {
        let best = null;
        for (const row of byAccountRows) {
          if (!row || typeof row !== 'object') continue;
          const rowEngine = String(row.engine ?? '').trim();
          const rowAccount = String(row.account_id ?? row.accountId ?? '').trim();
          if (!pool.accounts.some(a => a.engine === rowEngine && a.accountId === rowAccount)) continue;
          for (const m of Array.isArray(row.models) ? row.models : []) {
            if (!m || typeof m !== 'object') continue;
            const rate = Number(m.rate);
            if (!Number.isFinite(rate) || rate <= 0 || m.limited_free === true) continue;
            const tokens = positive(m.total_tokens ?? m.tokens);
            if (!best || tokens > best.tokens) {
              best = {tokens, model: String(m.model ?? m.name ?? '').trim(), rate, rateTag: String(m.rate_tag ?? '').trim() || `${rate}×`};
            }
          }
        }
        if (best) rateInfo = best;
      }
      if (!rateInfo) continue;
      const approxCalls = Math.max(0, Math.floor(pool.credits / rateInfo.rate));
      const callsShort = formatApproxCallsShort(approxCalls, pool.credits);
      const friendlyModel = (formatFriendlyModelName(rateInfo.model) || '主力模型').replace(/\bSg\b/g, 'SG');
      const compactModel = formatCompactCreditModelName(friendlyModel);
      const rateTag = rateInfo.rateTag || `${rateInfo.rate}×`;
      pool.rateInfo = {
        ...rateInfo,
        approxCalls,
        callsShort,
        friendlyModel,
        compactModel,
        rateTag,
        text: `约可调 ${callsShort} · ${friendlyModel} ${rateTag}`,
        title: `按 ${friendlyModel} (${rateTag}) 折算约可调用 ${approxCalls.toLocaleString('en-US')} 次`,
      };
    }
    return pools;
  }
  function renderUsageGlobalBar(data, model) {
    const an = data ? currentUsageAnalytics(data) : {};
    const totals = an?.totals || {};
    const daily = Array.isArray(an?.daily) ? an.daily : [];
    const todayKey = getTodayDateKeyCn();
    const todayDay = findUsageTodayDay(data, todayKey) || {};
    const days = usageAnalyticsWindowDays(an, state.usageDays);
    const todayTokens = resolveUsageTodayTokens(data, todayKey);
    const todayTurns = positive(todayDay.turns);
    const todayCost = positive(todayDay.cost_usd);
    const loggedInCount = model?.loggedInAccounts?.length || 0;
    const totalCount = loggedInCount + (model?.loggedOutAccounts?.length || 0);
    // 独立积分池：手机端摘要条按池展示，严禁把国内与国际或第三方积分相加。
    const creditPools = collectIndependentCreditPools(data, model);
    // 健康信号胶囊：拆分整号受限（红）、仅部分模型限流（琥珀）、余量耗尽与待签提示。
    let blockedCount = 0, partialCount = 0, exhaustCount = 0, firstExhausted = null;
    const blockedItems = [];
    const partialItems = [];
    const partialModels = [];
    const seenPartialModel = new Set();
    const cooldowns = collectActiveCooldowns(data, model);
    const rlEngines = new Set();
    for (const cd of cooldowns) {
      const eng = String(cd.engine || '').trim();
      if (eng && getCooldownScope(cd) === 'account') rlEngines.add(eng);
    }
    for (const item of model?.loggedInAccounts || []) {
      const snap = accountQuotaSnapshot(item.engine, item.quota, item.acct);
      const itemCooldowns = collectAccountCooldowns(data, item.engine, item.quota, item.acct);
      const cdState = getAccountCooldownState(item.acct, itemCooldowns);
      if (cdState.accountLimited) {
        blockedCount += 1;
        blockedItems.push({engine: item.engine, accountId: workbenchAccountId(item.acct), cdState});
      } else if (cdState.partialLimited) {
        partialCount += 1;
        partialItems.push({engine: item.engine, accountId: workbenchAccountId(item.acct), cdState});
        for (const m of cdState.modelTitles || []) {
          const key = String(m).toLowerCase();
          if (key && !seenPartialModel.has(key)) { seenPartialModel.add(key); partialModels.push(m); }
        }
      }
      // 已用完独立于整号 429 计数：账号同时整号 429 与余额/积分耗尽时两项均需统计，避免 else 互斥漏算。
      if (snap?.exhausted === true) {
        exhaustCount += 1;
        if (!firstExhausted) firstExhausted = item;
      }
    }
    const dateStr = (() => {
      try {
        const nowMs = Date.now();
        const { name } = usageTimezoneConfig();
        const parts = usageDatePartsInTimezone(nowMs, name);
        return `${usageTimezoneOffsetLabel(nowMs)} ${parts.month}-${parts.day}`;
      } catch (_) { return ''; }
    })();
    let pillHtml = '';
    if (blockedCount > 0 || exhaustCount > 0 || partialCount > 0) {
      const pills = [];
      if (blockedCount > 0 || exhaustCount > 0) {
        const bits = [];
        if (blockedCount > 0) bits.push(`${blockedCount} 个整号 429`);
        if (exhaustCount > 0) bits.push(`${exhaustCount} 个已用完`);
        const target = blockedItems[0];
        const cd = cooldowns.find(cdItem => getCooldownScope(cdItem) === 'account') || cooldowns[0];
        const jumpItem = target ? null : (cd ? null : firstExhausted);
        const jumpEngine = String(target?.engine || cd?.engine || jumpItem?.engine || '').trim();
        const found = jumpEngine ? model?.engineEntries?.find(entry => entry.engine === jumpEngine || (uiWorkbuddyFamily(entry.engine) && uiWorkbuddyFamily(jumpEngine))) : null;
        let jumpAccount = String(target?.accountId || cd?.account_id || (jumpItem ? workbenchAccountId(jumpItem.acct) : '') || '').trim();
        if (!jumpAccount) {
          const active = found?.accounts?.find(acct => acct.is_active) || found?.accounts?.[0];
          jumpAccount = active ? workbenchAccountId(active) : '';
        }
        pills.push(`<button type="button" class="usage-status-pill is-err" data-usage-alert-jump="${escapeHtml(jumpEngine)}:${escapeHtml(jumpAccount)}" title="点击查看异常账号">● ${escapeHtml(bits.join(' · '))}</button>`);
      }
      if (partialCount > 0) {
        const target = partialItems[0];
        const modelTitle = partialModels.length
          ? `受限模型：${partialModels.join('、')} · 其余模型与付费模型仍可用`
          : '仅部分模型受限 · 其余模型与付费模型仍可用';
        const jumpEngine = String(target?.engine || '').trim();
        const jumpAccount = String(target?.accountId || '').trim();
        pills.push(`<button type="button" class="usage-status-pill is-partial" data-usage-alert-jump="${escapeHtml(jumpEngine)}:${escapeHtml(jumpAccount)}" title="${escapeHtml(modelTitle)}">● ${partialCount} 个部分模型 429</button>`);
      }
      pillHtml = pills.join('');
    } else {
      pillHtml = `<span class="usage-status-pill is-ok">● 全部账号健康</span>`;
    }
    // 手机端积分摘要：0 池显示 —，1 池显示原积分，多池紧凑分列展示各池积分，绝不跨池相加。
    // >=1000 压为 k 简写（6015→6k、12500→12.5k），<1000 保持整数，确保窄视口零省略截断。
    const fmtMobilePoolCredit = val => {
      const num = parseQuotaNum(val);
      if (num === null) return '—';
      if (Math.abs(num) >= 1000) {
        return `${(num / 1000).toFixed(1).replace(/\.0$/, '')}k`;
      }
      return String(Math.round(num));
    };
    const fullPoolName = pool => String(pool.label || '').replace(/\s*·\s*积分$/, '').trim() || pool.title || pool.key;
    const mobCreditLabel = creditPools.length >= 3 ? '分池积分' : '积分';
    let mobCreditHtml = '<span class="usage-mob-kpi-val mono">—</span>';
    let mobCreditTitle = '';
    if (creditPools.length === 1) {
      const pool = creditPools[0];
      const pendingHtml = pool.pending > 0 ? `<em class="usage-mob-kpi-pending">+${pool.pending}</em>` : '';
      mobCreditHtml = `<span class="usage-mob-kpi-val mono" title="${escapeHtml(`${pool.title} ${fmtFocusCredit(pool.credits)}${pool.rateInfo ? ` · ${pool.rateInfo.text}` : ''}`)}">${escapeHtml(fmtFocusCredit(pool.credits))}${pendingHtml}</span>`;
    } else if (creditPools.length >= 2) {
      const compactVals = creditPools.map(pool => fmtMobilePoolCredit(pool.credits));
      let text = '';
      if (creditPools.length === 2) {
        const poolMap = new Map(creditPools.map(pool => [pool.key, pool]));
        const dualWb = poolMap.has('workbuddy') && poolMap.has('workbuddy_intl');
        text = dualWb
          ? `国 ${fmtMobilePoolCredit(poolMap.get('workbuddy').credits)} · 际 ${fmtMobilePoolCredit(poolMap.get('workbuddy_intl').credits)}`
          : `${compactVals[0]} / ${compactVals[1]}`;
      } else {
        text = compactVals.slice(0, 3).join(' / ');
        if (creditPools.length > 3) text += ` +${creditPools.length - 3}`;
      }
      // 多池 title 保留完整池名与精确积分，不混加、不缩写。
      mobCreditTitle = creditPools.map(pool => `${fullPoolName(pool)} ${fmtFocusCredit(pool.credits)}`).join(' · ');
      mobCreditHtml = `<span class="usage-mob-kpi-val mono is-pools" title="${escapeHtml(mobCreditTitle)}">${escapeHtml(text)}</span>`;
    }
    // 手机端精简 3 列无截断摘要条（桌面端隐藏）。
    const mobStrip = `<div class="usage-mob-kpi-strip" aria-hidden="false">
      <div class="usage-mob-kpi"><span class="usage-mob-kpi-label">今日</span><span class="usage-mob-kpi-val mono">${data ? fmtTokens(todayTokens) : '—'}</span></div>
      <div class="usage-mob-kpi"><span class="usage-mob-kpi-label">已登录</span><span class="usage-mob-kpi-val mono">${data ? loggedInCount : '—'}/${totalCount}</span></div>
      <div class="usage-mob-kpi"><span class="usage-mob-kpi-label">${escapeHtml(mobCreditLabel)}</span>${mobCreditHtml}</div>
    </div>`;
    return `<div class="usage-topbar" data-usage-global-bar>
      <div class="usage-topbar-left">${pillHtml}${dateStr ? `<span class="usage-topbar-date mono">${escapeHtml(dateStr)}</span>` : ''}</div>
      <div class="usage-topbar-right">${usageRefreshButton()}</div>
    </div>${mobStrip}`;
  }
  function renderUsageMasterPaneHtml(data, model, selection) {
    const an = data ? currentUsageAnalytics(data) : {};
    const days = usageAnalyticsWindowDays(an, state.usageDays);
    const overviewSelected = selection.kind === 'overview';
    const overviewSub = data
      ? `近 ${days} 天 ${fmtTokens(positive(an?.totals?.total_tokens))} Tokens · ${model?.loggedInAccounts?.length || 0} 个账号`
      : '全局统计与排行';
    const parts = [];
    // 总览入口吸顶：左侧滚动时始终可见。
    parts.push(`<div class="usage-master-sticky"><button type="button" class="usage-nav-overview${overviewSelected ? ' is-selected' : ''}" data-usage-select="overview" aria-pressed="${overviewSelected}"${overviewSelected ? ' aria-current="true"' : ''}>
      <span class="usage-nav-ico usage-ov-ico" aria-hidden="true">▦</span>
      <div class="usage-nav-overview-text">
        <strong class="usage-nav-title usage-ov-title">焦点总览与趋势</strong>
        <small class="usage-nav-sub usage-ov-sub">${escapeHtml(overviewSub)}</small>
      </div>
      <span class="usage-nav-arrow" aria-hidden="true">›</span>
    </button></div>`);
    const todayKey = getTodayDateKeyCn();
    for (const entry of model?.engineEntries || []) {
      const engine = entry.engine;
      const q = entry.quota;
      const loggedAccounts = sortWorkbenchAccounts(entry.accounts.filter(acct => acct.logged_in === true), engine);
      if (!loggedAccounts.length) continue;
      const visibleAccounts = loggedAccounts;
      const engineToday = resolveUsageEngineTodayTokens(data, engine, entry.accounts, todayKey);
      const subagent = typeof resolveUsageSubagentAccount === 'function' ? resolveUsageSubagentAccount(engine, entry.accounts) : null;
      const subagentId = subagent ? String(subagent.account_id || '') : '';
      const boundProviderIds = [...new Set(visibleAccounts.map(acct => resolveAccountProvider(acct, model?.providers)?.pid).filter(pid => pid && providerSupportsRemoteQuota((model?.providers || []).find(p => String(p.id) === pid))))];
      const refreshProviderId = boundProviderIds[0] || '';
      const nativeRefreshSupported = visibleAccounts.some(acct => canLiveQueryQuota({...q, ...acct, engine}));
      const nativeBusy = isQuotaCardRefreshing(engine) || Boolean(state.acctQuotaLoading?.[engine]?.force);
      const nativeDone = !nativeBusy && globalThis.IconButtonFeedback?.isDoneActive(`quota-card:${engine}`) === true;
      const providerBusy = Boolean(refreshProviderId && state.providerQuotaChecking?.[refreshProviderId]);
      const providerDone = !providerBusy && globalThis.IconButtonFeedback?.isDoneActive(`provider-quota:${refreshProviderId}`) === true;
      const refreshBtn = nativeRefreshSupported
        ? `<button type="button" class="usage-icon-btn${nativeBusy ? ' is-busy' : ''}${nativeDone ? ' is-refresh-done' : ''}" data-icon-only="1" data-quota-card-refresh="${escapeHtml(engine)}" title="${nativeBusy ? '刷新中…' : (nativeDone ? '已刷新' : `刷新 ${escapeHtml(cleanEngineTitle(engine))} 额度`)}" aria-label="${nativeBusy ? '刷新中…' : (nativeDone ? '已刷新' : `刷新 ${escapeHtml(cleanEngineTitle(engine))} 额度`)}" data-icon-idle-title="刷新 ${escapeHtml(cleanEngineTitle(engine))} 额度"${nativeBusy ? ' disabled aria-busy="true"' : ''}>${nativeBusy ? quotaRefreshIconSvg(true) : (nativeDone ? quotaRefreshDoneIconSvg() : quotaRefreshIconSvg())}</button>`
        : refreshProviderId
          ? `<button type="button" class="usage-icon-btn${providerBusy ? ' is-busy' : ''}${providerDone ? ' is-refresh-done' : ''}" data-icon-only="1" data-check-provider-quota="${escapeHtml(refreshProviderId)}" title="${providerBusy ? '刷新中…' : (providerDone ? '已刷新' : '刷新绑定渠道余额')}" aria-label="${providerBusy ? '刷新中…' : (providerDone ? '已刷新' : '刷新绑定渠道余额')}" data-icon-idle-title="刷新绑定渠道余额"${providerBusy ? ' disabled aria-busy="true"' : ''}>${providerBusy ? quotaRefreshIconSvg(true) : (providerDone ? quotaRefreshDoneIconSvg() : quotaRefreshIconSvg())}</button>`
          : '';
      const manageBtn = state.engineAccounts
        ? `<button type="button" class="usage-icon-btn" data-manage-accounts="${escapeHtml(engine)}" title="管理 ${escapeHtml(cleanEngineTitle(engine))} 账号" aria-label="管理 ${escapeHtml(cleanEngineTitle(engine))} 账号">⚙</button>`
        : '';
      const accountRows = visibleAccounts.map(acct => {
        const accountId = workbenchAccountId(acct);
        const value = `account:${engine}:${accountId}`;
        const selected = selectionMatchesUsage(selection, value);
        const loggedIn = acct.logged_in === true;
        const snap = accountQuotaSnapshot(engine, q, acct, model?.providers);
        const today = getAccountDayUsage(data, engine, accountId, todayKey);
        const isSubagent = !acct.is_active && subagentId && String(acct.account_id || '') === subagentId;
        const accountCooldowns = collectAccountCooldowns(data, engine, q, acct);
        const tier = classifyAccountTier(engine, q, acct, snap, today.total_tokens, isSubagent, accountCooldowns);
        const name = workbenchAccountDisplayName(engine, acct);
        const tags = [];
        if (loggedIn && acct.is_active) tags.push('<span class="usage-tag is-ok">当前</span>');
        if (isSubagent) tags.push('<span class="usage-tag is-accent">子代理</span>');
        const isCritical = tier.tier === 'is-critical';
        const isPartial = tier.tier === 'is-partial';
        const isIdle = tier.tier === 'is-idle';
        const cdState = tier.cdState || getAccountCooldownState(acct, accountCooldowns);
        const wbNativeCredits = isWorkbuddyNativeCredits(engine, acct, snap);
        const compactIdle = isIdle && !snap?.provider && !snap?.lowBalance;
        // 状态点与标签：critical 用红、partial 用琥珀、active 正常、idle 灰点降噪。
        const dotTone = isCritical ? 'is-err' : isPartial ? 'is-warn' : isIdle ? 'is-muted' : (snap?.tone && snap.tone !== 'is-ok' ? snap.tone : 'is-ok');
        if (isPartial) {
          tags.push('<span class="usage-tag is-warn">部分 429</span>');
        } else if (isCritical) {
          if (tier.accountLimited) tags.push('<span class="usage-tag is-err">整号 429</span>');
          else if (tier.partialLimited) tags.push('<span class="usage-tag is-warn">部分 429</span>');
          if (tier.exhausted) tags.push(`<span class="usage-tag is-err">${wbNativeCredits ? '积分已用完' : '已用完'}</span>`);
        }
        // 右上角焦点值：critical 标红、partial 标琥珀、active 标翠绿/琥珀、idle 不显示大值。
        let heroVal = '', heroCls = 'usage-nav-hero-val mono';
        if (isPartial) {
          heroCls += ' is-partial';
          const remain = (tier.remainText || (tier.cooldown ? cooldownRemainingText(tier.cooldown) : '')).replace(/^剩\s*/, '');
          const modelCount = cdState.models.length;
          // 左侧已有「部分 429」标签，右侧紧凑展示完整倒计时（多模型附数量），避免硬截断出现双省略号。
          if (modelCount > 1) {
            heroVal = remain ? `${modelCount} 模型 · ${remain}` : `${modelCount} 模型 429`;
          } else {
            heroVal = remain ? `剩 ${remain}` : '部分 429';
          }
        } else if (snap?.provider && !tier.rateLimited) {
          heroCls += snap.tone && snap.tone !== 'is-ok' ? ` ${snap.tone}` : ' is-ok';
          heroVal = snap.heroText || '';
        } else if (isCritical) {
          heroCls += ' is-err';
          if (tier.accountLimited) {
            const remain = tier.remainText || (tier.cooldown ? cooldownRemainingText(tier.cooldown) : '');
            if (tier.exhausted) {
              // 整号 429 叠加积分耗尽时，左侧已有双红标（甚至三标），右侧仅紧凑展示剩余时间，避免叠字。
              heroVal = remain ? `剩 ${remain.replace(/^剩\s*/, '')}` : '整号 429';
            } else {
              heroVal = remain ? `整号 429 · ${remain.replace(/^剩\s*/, '')}` : '整号 429';
            }
          } else if (tier.exhausted) {
            heroVal = '已用完';
          }
        } else if (!isIdle) {
          const isCredits = snap?.label === '可用积分' || snap?.label === '周期额度';
          if (isCredits && snap.hasQuota) {
            const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
            heroCls += snap.lowBalance ? ' is-warn' : ' is-ok';
            heroVal = avail !== null ? `${fmtFocusCredit(avail)} 积分${snap.lowBalance ? ' · 积分偏低' : ''}` : snap.text;
          } else if (tier.remPct != null) {
            const tone = snap?.tone === 'is-warn' ? 'is-warn' : 'is-ok';
            heroCls += ` ${tone}`;
            heroVal = `${fmtFocusPct(tier.remPct)}%`;
          }
        }
        const heroValHtml = heroVal ? `<span class="${heroCls}">${escapeHtml(heroVal)}</span>` : '';
        if (compactIdle) {
          // 3 档：极简单行，灰点 + 账号名 + 右侧淡灰状态。
          const idleTxt = snap?.hasQuota && snap.pct != null
            ? `${fmtFocusPct(snap.pct)}% 待命`
            : (snap?.text || '待命');
          return `<button type="button" class="usage-nav-item is-idle${selected ? ' is-selected' : ''}" data-usage-select="${escapeHtml(value)}" aria-pressed="${selected}"${selected ? ' aria-current="true"' : ''} title="${escapeHtml(name)}">
            <div class="usage-nav-row1">
              <span class="usage-nav-ident usage-nav-identity"><span class="usage-dot is-muted"></span><span class="usage-nav-name">${escapeHtml(name)}</span></span>
              <span class="usage-nav-hero-val mono is-muted">${escapeHtml(idleTxt)}</span>
            </div>
          </button>`;
        }
        // 1 档 / 2 档：双行布局。
        const pct = snap.pct == null ? null : Math.max(0, Math.min(100, snap.pct));
        // critical 进度条严禁翠绿：用 is-err 色调；partial 保持正常健康色不刺红。
        const miniBarTone = isCritical ? 'is-err' : (isPartial ? (snap.tone === 'is-warn' ? 'is-warn' : '') : (snap.tone && snap.tone !== 'is-ok' ? snap.tone : ''));
        const miniBar = pct === null ? '' : `<span class="usage-mini-bar" aria-hidden="true"><i class="${miniBarTone}" style="width:${pct.toFixed(1)}%"></i></span>`;
        // 第二行左侧：精简余量（critical 标红显示核心问题；partial 明确其余仍可用）。
        let quotaText;
        if (snap?.provider) {
          quotaText = snap.text;
        } else if (isPartial) {
          const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
          const isCredits = snap?.label === '可用积分' || snap?.label === '周期额度';
          if (isCredits && avail !== null) quotaText = `${fmtFocusCredit(avail)} 积分 · 其余可用`;
          else if (snap?.hasQuota && snap.text) quotaText = `${snap.text} · 其余可用`;
          else quotaText = '部分模型 429 · 其余可用';
        } else if (isCritical) {
          // 积分已用完叠加部分 429 时，第二行保留受限模型恢复倒计时，避免需悬停才能看到。
          const partialCd = tier.cooldown || cdState?.primary || (Array.isArray(cdState?.cooldowns) ? cdState.cooldowns[0] : null);
          const rawRemain = String(tier.remainText || (partialCd ? cooldownRemainingText(partialCd) : '') || '').trim();
          const partialRemainTxt = (!tier.accountLimited && tier.partialLimited)
            ? (rawRemain ? (rawRemain === '即将恢复' || rawRemain.startsWith('剩') ? rawRemain : `剩 ${rawRemain}`) : '部分 429')
            : '';
          if (tier.accountLimited) {
            const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
            quotaText = avail !== null ? `${fmtFocusCredit(avail)} 积分 · 整号 429` : '整号 429 限流中';
          } else if (wbNativeCredits) {
            const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
            quotaText = `${fmtFocusCredit(avail ?? 0)} 积分 · ${tier.partialLimited ? partialRemainTxt : '限免可用'}`;
          } else {
            const label = snap?.label || '额度';
            const pctTxt = tier.remPct != null ? fmtFocusPct(tier.remPct) : '0';
            quotaText = `${label} ${pctTxt}% · ${tier.partialLimited ? partialRemainTxt : '已用完'}`;
          }
        } else if (!snap?.provider && snap?.resetText && snap?.label && snap?.pct != null) {
          // 右上角已展示剩余百分比，左栏第二行直接给「窗口 · 具体重置时刻」，避免被进度条挤断时间。
          const compactReset = snap.resetText.startsWith('最近重置 ')
            ? `${snap.resetText.slice(5)} 重置`
            : snap.resetText.replace(/\s*重置$/, '');
          quotaText = `${snap.label} · ${compactReset}`;
        } else {
          quotaText = snap.text;
          if (!snap?.provider && snap?.resetText) quotaText += ` · ${snap.resetText}`;
        }
        const cdTitleBits = [];
        if (wbNativeCredits && tier.exhausted && !cdState.accountLimited) {
          cdTitleBits.push(`积分已用完（付费积分模型不可用${cdState.partialLimited ? '' : '，0× 限免模型仍可用'}）`);
        }
        if (cdState.partialLimited) {
          const modelNames = (cdState.modelTitles || []).join('、') || '部分模型';
          const remainTxt = tier.remainText || (tier.cooldown ? cooldownRemainingText(tier.cooldown) : '');
          cdTitleBits.push(`部分模型 429：${modelNames}${remainTxt ? ` · ${remainTxt}` : ''}${wbNativeCredits && tier.exhausted ? ' · 其余限免模型可用' : ' · 其余/付费模型可用'}`);
        } else if (cdState.accountLimited) {
          const remainTxt = tier.remainText || (tier.cooldown ? cooldownRemainingText(tier.cooldown) : '');
          cdTitleBits.push(`整号 429 限流${remainTxt ? ` · ${remainTxt}` : ''}`);
        }
        const rowTitle = [name, ...cdTitleBits, snap?.title, snap?.resetTitle].filter(Boolean).join(' · ');
        // 第二行右侧：今日 Token（彻底删除截断的模型长名）。
        const todayTxt = today.total_tokens > 0 ? `今日 ${fmtTokens(today.total_tokens)}` : '';
        return `<button type="button" class="usage-nav-item ${tier.tier}${selected ? ' is-selected' : ''}${acct.is_active ? ' is-active-acct' : ''}" data-usage-select="${escapeHtml(value)}" aria-pressed="${selected}"${selected ? ' aria-current="true"' : ''} title="${escapeHtml(rowTitle)}">
          <div class="usage-nav-row1">
            <span class="usage-nav-ident usage-nav-identity"><span class="usage-dot ${dotTone}"></span><span class="usage-nav-name">${escapeHtml(name)}</span>${tags.join('')}</span>
            ${heroValHtml}
          </div>
          <div class="usage-nav-row2">
            <span class="usage-nav-quota mono${isCritical ? ' is-err' : (isPartial ? ' is-warn' : '')}">${escapeHtml(quotaText)}</span>
            ${miniBar}
            ${todayTxt ? `<span class="usage-nav-today mono">${escapeHtml(todayTxt)}</span>` : ''}
          </div>
        </button>`;
      }).join('');
      // 引擎组头智能健康摘要：拆分整号不可用（红）与仅部分模型限流（琥珀）。
      let groupBlocked = 0, groupPartial = 0, groupExhaust = 0, groupOk = 0, groupCredits = 0, groupLow = 0;
      for (const acct of visibleAccounts) {
        const snap = accountQuotaSnapshot(engine, q, acct, model?.providers);
        const cdState = getAccountCooldownState(acct, collectAccountCooldowns(data, engine, q, acct));
        if (cdState.accountLimited) {
          groupBlocked += 1;
        } else if (snap?.exhausted === true) {
          groupExhaust += 1;
          if (cdState.partialLimited) groupPartial += 1;
        } else if (cdState.partialLimited) {
          groupPartial += 1;
          if (snap?.lowBalance === true) groupLow += 1;
          else groupOk += 1;
        } else if (snap?.lowBalance === true) groupLow += 1;
        else groupOk += 1;
        if (snap?.label === '可用积分' || snap?.label === '周期额度') {
          const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
          if (avail !== null) groupCredits += avail;
        }
      }
      let groupSum = '';
      const groupBits = [];
      if (groupBlocked + groupExhaust > 0) groupBits.push(`<span class="usage-nav-group-sum is-err">${groupBlocked + groupExhaust} 不可用</span>`);
      if (groupPartial > 0) groupBits.push(`<span class="usage-nav-group-sum is-partial">${groupPartial} 部分限流</span>`);
      if (groupBits.length) {
        groupSum = groupBits.join('');
      } else if (groupLow > 0) {
        groupSum = `<span class="usage-nav-group-sum is-warn">${groupLow} 个余量偏低</span>`;
      } else if (groupCredits > 0) {
        groupSum = `<span class="usage-nav-group-sum is-ok">余 ${escapeHtml(fmtFocusCredit(groupCredits))} 积分</span>`;
      } else {
        groupSum = `<span class="usage-nav-group-sum">${engineToday > 0 ? `今日 ${fmtTokens(engineToday)}` : '均充裕'}</span>`;
      }
      parts.push(`<div class="usage-nav-group" data-engine="${escapeHtml(engine)}">
        <div class="usage-nav-group-head">
          <span class="usage-nav-group-title"><span class="usage-nav-ico">${safeEngineIcon(engine)}</span>${escapeHtml(cleanEngineTitle(engine))}</span>
          <span class="usage-nav-group-meta" style="display:flex;align-items:center;gap:3px;margin-left:auto;flex:0 0 auto;">
            ${groupSum}
            ${refreshBtn}${manageBtn}
          </span>
        </div>
        ${accountRows}
      </div>`);
    }
    const loggedOut = model?.loggedOutAccounts || [];
    if (loggedOut.length) {
      const rows = loggedOut.map(({engine, acct}) => {
        const accountId = workbenchAccountId(acct);
        const value = `account:${engine}:${accountId}`;
        const selected = selectionMatchesUsage(selection, value);
        const name = workbenchAccountDisplayName(engine, acct);
        return `<button type="button" class="${selected ? 'is-selected' : ''}" data-usage-select="${escapeHtml(value)}" aria-pressed="${selected}" title="${escapeHtml(`${cleanEngineTitle(engine)} · ${name}`)}"><span class="usage-dot is-muted"></span><span>${escapeHtml(cleanEngineTitle(engine))} · ${escapeHtml(name)}</span></button>`;
      }).join('');
      parts.push(`<details class="usage-unauth-nav"><summary>未登录服务（${loggedOut.length}）</summary><div class="usage-unauth-nav-list">${rows}</div></details>`);
    }
    return parts.join('');
  }
  function renderAccountLoginAction(engine, q, acct, loggedIn) {
    const engineAttr = escapeHtml(engine);
    if (engine === 'glm') {
      return `<button type="button" class="soft-btn is-sm ${loggedIn ? '' : 'is-accent'} usage-btn" data-cfg-glm="1">${loggedIn ? '更换 Key' : '配置 Key'}</button>`;
    }
    if (engine === 'kimi') {
      const primary = `<button type="button" class="soft-btn is-sm usage-btn" data-login-engine="kimi">${loggedIn ? '终端 /usage' : '扫码登录'}</button>`;
      const key = `<button type="button" class="soft-btn is-sm usage-btn" data-cfg-kimi="1">${state.kimiConfig?.has_key ? '更换 Key' : '配置 Key'}</button>`;
      return `${primary}${key}`;
    }
    if (engine === 'agy') {
      return loggedIn
        ? `<button type="button" class="soft-btn is-sm usage-btn" data-pty-usage="agy">终端 /usage</button>`
        : `<button type="button" class="soft-btn is-sm is-accent usage-btn" data-login-engine="agy">一键登录</button>`;
    }
    return loggedIn
      ? `<button type="button" class="soft-btn is-sm usage-btn" data-pty-usage="${engineAttr}">打开终端</button>`
      : `<button type="button" class="soft-btn is-sm is-accent usage-btn" data-login-engine="${engineAttr}">一键登录</button>`;
  }
  function renderAccountWindowMetric(data, engine, q, acct, win, forecastRows, cdState = null) {
    const usedPct = win?.used_pct != null && Number.isFinite(Number(win.used_pct)) ? Number(win.used_pct) : null;
    let rem = usedPct !== null ? Math.max(0, 100 - Math.min(100, Math.max(0, usedPct))) : null;
    if (rem === null && win?.remaining_pct != null && Number.isFinite(Number(win.remaining_pct))) rem = quotaClampPct(win.remaining_pct);
    if (rem === null) {
      const total = parseQuotaNum(win?.total);
      const remain = parseQuotaNum(win?.remaining);
      if (total !== null && total > 0 && remain !== null) rem = quotaClampPct(remain * 100 / total);
    }
    if (rem === null) {
      const valueText = String(win?.value_text || '');
      const m = valueText.match(/剩余\s*(\d+(?:\.\d+)?)\s*%/)
        || (!/已用/.test(valueText) ? valueText.match(/(\d+(?:\.\d+)?)\s*%/) : null);
      if (m) rem = quotaClampPct(Number(m[1]));
    }
    const longCycle = isLongCycleQuotaWindow(win, false);
    const cd = cdState || getAccountCooldownState(acct);
    // 仅整号 429 标红；仅部分模型 429 时窗口保持健康色，重复脚注已合并到置顶双栏卡。
    const rateLimited = cd.accountLimited === true;
    const tone = rateLimited ? 'is-err' : (rem === null ? '' : quotaRemainingTone(rem, {longCycle}));
    const remText = rem === null ? '—' : `${fmtFocusPct(rem)}%`;
    const width = rem === null ? 0 : Math.max(0, Math.min(100, rem));
    const label = compactQuotaWindowLabel(win?.label || win?.window || '额度');
    const resetText = formatQuotaResetSummary(win, false);
    const resetTitle = formatQuotaResetFullTitle(win) || String(fmtResetTime(win, false) || '').trim();
    const valueText = String(win?.value_text || '').trim();
    const winKind = classifyForecastWindow(win);
    const winGroup = extractForecastGroup(win?.label);
    const row = (forecastRows || []).find(item => item && (winKind ? classifyForecastWindow(item) === winKind : true)
      && (!winGroup || !extractForecastGroup(item?.label) || extractForecastGroup(item.label) === winGroup));
    let forecast = '';
    if (row) {
      if (row.status === 'exhausted' || (row.used_pct != null && Number(row.used_pct) >= 100)) forecast = '已耗尽 · 等待重置';
      else if (row.est_remaining_tokens != null && positive(row.est_remaining_tokens) > 0) forecast = `余量 ≈ ${fmtForecastTokens(row.est_remaining_tokens)}`;
      else if (row.est_limit_tokens != null && positive(row.est_limit_tokens) > 0) forecast = `周期上限 ≈ ${fmtForecastTokens(row.est_limit_tokens)}`;
      else if (row.remaining_pct != null) forecast = `剩余 ${Number(row.remaining_pct).toFixed(0)}%`;
    }
    if (!forecast) {
      forecast = usageForecastSentence({...q, ...acct, engine, forecasts: [], windows: [win]}, data);
    }
    const footParts = [
      valueText ? {text: valueText} : null,
      resetText ? {text: resetText, title: resetTitle} : null,
      forecast ? {text: forecast} : null,
    ].filter(Boolean);
    return `<div class="usage-quota-metric">
      <div class="usage-qm-head"><span class="usage-qm-label">${escapeHtml(label)}</span><span class="usage-qm-pct mono ${tone}">${escapeHtml(remText)}</span></div>
      <div class="usage-qm-track"><i class="usage-qm-fill ${tone}" style="width:${width}%"></i></div>
      <div class="usage-qm-foot">${footParts.map(part => `<span${part.cls ? ` class="${part.cls}"` : ''}${part.title ? ` title="${escapeHtml(part.title)}"` : ''}>${escapeHtml(part.text)}</span>`).join('')}</div>
    </div>`;
  }
  function renderAccountCreditsMetric(engine, q, acct, cdState = null) {
    const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
    if (avail === null) {
      return `<div class="usage-quota-pair is-single"><div class="usage-quota-metric">
        <div class="usage-qm-head"><span class="usage-qm-label">剩余可用积分</span><span class="usage-qm-pct mono">—</span></div>
        <div class="usage-qm-track"><i class="usage-qm-fill" style="width:0%"></i></div>
        <div class="usage-qm-foot"><span>${escapeHtml(acct.note || '积分数据待刷新')}</span></div>
      </div></div>`;
    }
    const cap = parseQuotaNum(acct.credits_capacity);
    let remPct = quotaCreditsRemainingPct(acct);
    if (remPct == null && cap !== null && cap > 0) remPct = quotaClampPct(avail * 100 / cap);
    const cd = cdState || getAccountCooldownState(acct);
    // 仅整号 429 标红；仅部分模型 429 时积分数字/进度条/窗口保持健康色，重复脚注已合并到置顶双栏卡。
    const rateLimited = cd.accountLimited === true;
    const exhausted = avail <= 0;
    const lowBalance = !exhausted && avail <= resolveLowCreditThreshold(acct);
    const tone = rateLimited || exhausted ? 'is-err' : lowBalance ? 'is-warn' : (remPct == null ? '' : quotaRemainingTone(remPct, {longCycle: true, lowRemainingWarning: false}));
    const width = remPct == null ? 0 : Math.max(0, Math.min(100, remPct));
    const usedPct = parseQuotaNum(acct.credits_used_pct);
    const capTxt = cap !== null ? `总额 ${fmtFocusCredit(cap)}` : '官方实时同步';
    const usedTxt = usedPct != null ? ` · 已用 ${Number(usedPct).toFixed(0)}%` : (remPct != null ? ` · 剩余 ${Number(remPct.toFixed(0))}%` : '');
    const pendingCredit = acct.checkin && uiCheckinSupported(engine) && acct.checkin.active !== false && !acct.checkin.today_checked_in
      ? wbCheckinFallbackCredit(acct.checkin, engine) : 0;
    const wbExhaustTxt = uiWorkbuddyFamily(engine) && !isWorkbuddyIntlFree(engine, acct) && !cd.accountLimited
      ? (cd.partialLimited ? '积分已用完 · 付费模型不可用' : '积分已用完 · 0× 限免仍可用')
      : '已用完';
    const stateTxt = exhausted ? wbExhaustTxt : lowBalance ? `积分偏低${pendingCredit ? ` · 可签到 +${pendingCredit}` : ''}` : '';
    const nearestMs = nearestCreditExpiryMs(acct);
    const expiryTxt = nearestMs !== null ? `最近到期 ${fmtCreditExpiry(nearestMs)}` : '';
    const wbWins = Array.isArray(acct.windows) ? acct.windows : [];
    return `<div class="usage-quota-pair is-single"><div class="usage-quota-metric usage-credits-card">
      <div class="usage-qm-head"><span class="usage-qm-label">剩余可用积分</span><span class="usage-qm-pct mono ${tone}">${escapeHtml(fmtFocusCredit(avail))}</span></div>
      <div class="usage-qm-track"><i class="usage-qm-fill ${tone}" style="width:${width}%"></i></div>
      <div class="usage-qm-foot"><span>${escapeHtml(capTxt + usedTxt)}</span><span>${escapeHtml(expiryTxt)}</span>${stateTxt ? `<span>${escapeHtml(stateTxt)}</span>` : ''}</div>
      ${renderCreditGroupsHtml(acct)}
      ${renderCreditExpiries(acct)}
      ${renderNearestCreditExpiryNote(acct)}
      ${wbWins.length ? renderQuotaWindowsHtml(wbWins.map(w => ({...w, __usageRateLimited: rateLimited})), true) : ''}
    </div></div>`;
  }
  function renderLowBalanceThresholdForm(pid, provider, live) {
    const prefs = state.uiPrefs?.low_balance_thresholds || {};
    const scoped = prefs.providers?.[pid] || {};
    const defaults = resolveLowBalanceThreshold(null, live?.currency);
    const field = (name, label, value, placeholder, max = '') => `<div class="budget-field"><label><span class="field-label">${label}</span>
      <input class="clean-input mono budget-amount" name="${name}"${name === 'low_balance_threshold' ? ' data-low-balance-threshold' : ''} type="number" inputmode="decimal" step="any" min="0"${max ? ` max="${max}"` : ''} placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(value ?? '')}"></label></div>`;
    return `<form class="budget-panel" data-low-balance-save="${escapeHtml(pid)}">
      <div class="budget-panel-head"><strong>预警阈值 · ${escapeHtml(provider?.name || pid)}</strong><button type="button" class="soft-btn is-sm" data-low-balance-close aria-label="关闭预警阈值编辑">×</button></div>
      <div class="budget-inputs">${field('low_balance_threshold', '余额金额阈值', scoped.low_balance_threshold, `全局 ${defaults.amount}`)}${field('low_balance_pct', '剩余占比阈值 (%)', scoped.low_balance_pct, `全局 ${defaults.pct}`, 100)}${field('credits', '积分阈值', prefs.credits, '默认 50')}</div>
      <div class="budget-actions"><button type="button" class="soft-btn budget-primary" data-low-balance-save>保存阈值</button><button type="button" class="soft-btn" data-low-balance-close>取消</button><span role="status" class="quota-note">留空恢复全局默认；渠道自带阈值优先。</span></div>
    </form>`;
  }
  function readLowBalanceThresholdForm(form) {
    const read = (name, max = Infinity) => {
      const raw = String(form.elements?.[name]?.value ?? '').trim();
      if (!raw) return null;
      const value = lowBalanceThresholdNumber(raw, 0, max);
      if (value === null) throw new Error(max === 100 ? '剩余占比阈值需在 0 到 100 之间' : '预警阈值不能为负数');
      return value;
    };
    return {low_balance_threshold: read('low_balance_threshold'), low_balance_pct: read('low_balance_pct', 100), credits: read('credits')};
  }
  function editLowBalanceThresholds(id) {
    const pid = String(id || '').trim();
    state.lowBalanceEditingId = state.lowBalanceEditingId === pid ? '' : pid;
    if (state.lowBalanceEditingId) state.budgetEditingId = '';
    if (usageBody()?.querySelector?.('[data-usage-workbench]')) redrawUsageDetailOnly();
    else redrawUsageView();
    usageBody()?.querySelector?.('[data-low-balance-threshold]')?.focus?.({preventScroll: true});
  }
  async function saveLowBalanceThresholdForm(form) {
    const pid = String(form.dataset?.lowBalanceSave || '').trim();
    const button = form.querySelector?.('[data-low-balance-save]');
    const status = form.querySelector?.('[role="status"]');
    if (!pid || button?.disabled) return false;
    if (button) button.disabled = true;
    if (status) status.textContent = '正在保存…';
    try {
      const values = readLowBalanceThresholdForm(form);
      const current = state.uiPrefs?.low_balance_thresholds || {};
      const providers = {...(current.providers || {})};
      const scoped = {...(providers[pid] || {}), low_balance_threshold: values.low_balance_threshold, low_balance_pct: values.low_balance_pct};
      if (scoped.low_balance_threshold === null && scoped.low_balance_pct === null) delete providers[pid];
      else providers[pid] = scoped;
      const patch = {low_balance_thresholds: {...current, providers, credits: values.credits}};
      if (typeof saveUiPrefsNow !== 'function') throw new Error('偏好保存接口不可用');
      const result = await saveUiPrefsNow(patch);
      if (!result?.ok) throw new Error(result?.error || '预警阈值保存失败');
      state.uiPrefs ||= {};
      state.uiPrefs.low_balance_thresholds = result.prefs?.low_balance_thresholds || patch.low_balance_thresholds;
      state.lowBalanceEditingId = '';
      if (usageBody()?.querySelector?.('[data-usage-workbench]')) redrawUsageDetailOnly();
      else redrawUsageView();
      if (typeof showToast === 'function') showToast('预警阈值已保存');
      return true;
    } catch (error) {
      if (status) status.textContent = error?.message || '预警阈值保存失败';
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }
  function renderBoundProviderQuotaCard(acct, providers = null) {
    const binding = accountProviderContext(acct, providers);
    if (!binding) return '';
    const {provider, live, pid} = binding;
    const eff = provider ? providerEffectiveRemoteQuota(provider) : {enabled: false, label: '', preset: ''};
    const checking = Boolean(state.providerQuotaChecking?.[pid]);
    const checkBtn = `<button type="button" class="soft-btn is-sm" data-check-provider-quota="${escapeHtml(pid)}"${checking ? ' disabled aria-busy="true"' : ''}>${checking ? '查询中…' : '↻ 查余额'}</button>`;
    const configBtn = `<button type="button" class="soft-btn is-sm" data-edit-custom-quota="${escapeHtml(pid)}">配置余额查询</button>`;
    const remotePanel = live
      ? renderProviderRemoteQuota(live, provider)
      : `<div class="budget-remote-empty"><span>${eff.enabled ? `余额监控已启用（${escapeHtml(eff.label || eff.preset)}），点击查余额获取最新金额。` : '尚未启用远端余额监控，请先配置余额查询。'}</span>${eff.enabled ? checkBtn : configBtn}</div>`;
    const budget = provider?.budget;
    const editing = Boolean(provider && state.budgetEditingId === pid);
    const b = budget || provider || {};
    const toggle = positive(b.daily_limit_usd) ? `日 ${usageMoney(b.daily_limit_usd, budgetLimit)} · 调整`
      : positive(b.total_limit_usd) ? `总 ${usageMoney(b.total_limit_usd, budgetLimit)} · 调整` : '调整预算';
    const budgetBtn = provider ? `<button type="button" class="soft-btn is-sm budget-toggle" data-budget-action="edit-budget" data-budget-toggle="${escapeHtml(pid)}" aria-expanded="${editing}">${editing ? '收起预算' : toggle}</button>` : '';
    const thresholdEditing = state.lowBalanceEditingId === pid;
    const thresholdBtn = `<button type="button" class="soft-btn is-sm" data-low-balance-toggle="${escapeHtml(pid)}" aria-expanded="${thresholdEditing}">${thresholdEditing ? '收起阈值' : '预警阈值'}</button>`;
    const budgetMeters = budget ? renderProviderBudgetMeters(budget, provider) : '';
    const budgetHtml = budgetMeters ? `<div class="usage-bound-budget"><div class="usage-bound-budget-head"><strong>本地预算</strong></div>${budgetMeters}</div>` : '';
    const panel = editing ? `<form class="budget-panel" data-budget-save="${escapeHtml(pid)}">
      <div class="budget-panel-head"><strong>设置限额 · ${escapeHtml(provider.name || pid)}</strong><button type="button" class="soft-btn is-sm" data-budget-close aria-label="关闭限额编辑">×</button></div>
      ${renderBudgetInputs(budget || provider)}
      <div class="budget-actions"><button type="submit" class="soft-btn budget-primary">保存限额</button><button type="button" class="soft-btn" data-budget-close>取消</button><span role="status" class="quota-note"></span></div>
    </form>` : '';
    const thresholdPanel = thresholdEditing ? renderLowBalanceThresholdForm(pid, provider, live) : '';
    return `<section class="quota-card usage-bound-provider-card" aria-label="绑定渠道余额">
      <div class="quota-head"><div class="quota-brand"><span class="provider-dot">${safeEngineIcon(pid)}</span><strong>绑定渠道余额</strong></div><div class="quota-actions">${checkBtn}${budgetBtn}${thresholdBtn}</div></div>
      <div class="usage-bound-provider-body">${remotePanel}${budgetHtml}</div>${panel}${thresholdPanel}
    </section>`;
  }
  function renderAccountQuotaSection(data, engine, q, acct, loggedIn, forecastRows, providers = null) {
    if (!loggedIn) {
      return `<div class="usage-quota-pair is-single"><div class="usage-quota-metric usage-quota-empty">
        <div class="usage-qm-head"><span class="usage-qm-label">${escapeHtml(cleanEngineTitle(engine))} · 未登录</span><span class="usage-qm-pct mono">—</span></div>
        <div class="usage-qm-track"><i class="usage-qm-fill" style="width:0%"></i></div>
        <div class="usage-qm-foot"><span>登录后即可同步官方额度、积分与实时用量</span></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">${renderAccountLoginAction(engine, q, acct, loggedIn)}</div>
      </div></div>`;
    }
    const boundProvider = accountProviderContext(acct, providers);
    if (boundProvider) return renderBoundProviderQuotaCard(acct, providers);
    // 统一双层冷却判定：仅整号 429 标红，部分模型 429 保留健康色并在配额卡脚注提示。
    const cdState = getAccountCooldownState(acct, collectAccountCooldowns(data, engine, q, acct));
    const mode = String(acct.display_mode || acct.billing_mode || acct.quota_mode || '');
    const avail = parseQuotaNum(acct.credits_total ?? acct.credits);
    const isIntlFree = isWorkbuddyIntlFree(engine, acct);
    if (!isIntlFree && (mode === 'credits' || avail !== null)) {
      return renderAccountCreditsMetric(engine, q, acct, cdState);
    }
    let wins = normalizeQuotaWindows(engine, Array.isArray(acct.windows) ? acct.windows : (Array.isArray(q?.windows) ? q.windows : []));
    if (isIntlFree && (!Array.isArray(wins) || !wins.length)) {
      const nums = freeQuotaNumbers(acct);
      if (isWorkbuddyFreeQuotaKnown(acct) && nums.pct != null) {
        wins = [{label: '周期额度', window: 'free_quota', kind: 'free_quota', used_pct: nums.pct, reset_at: acct.reset_at, reset_at_iso: acct.reset_at_iso, reset_text: acct.reset_text}];
      }
    }
    if (Array.isArray(wins) && wins.length) {
      const cards = wins.map(win => renderAccountWindowMetric(data, engine, q, acct, win, forecastRows, cdState)).join('');
      return `<div class="usage-quota-pair${wins.length <= 1 ? ' is-single' : ''}">${cards}</div>`;
    }
    const issue = accountQuotaIssue(acct) || accountQuotaIssue(q) || '暂未获取到额度窗口';
    return `<div class="usage-quota-pair is-single"><div class="usage-quota-metric">
      <div class="usage-qm-head"><span class="usage-qm-label">实时额度</span><span class="usage-qm-pct mono">—</span></div>
      <div class="usage-qm-track"><i class="usage-qm-fill" style="width:0%"></i></div>
      <div class="usage-qm-foot"><span>${escapeHtml(issue)}</span></div>
    </div></div>`;
  }
  function renderAccountCheckinSection(engine, q, acct, loggedIn) {
    if (!loggedIn || !uiCheckinSupported(engine)) return '';
    const ck = acct.checkin || (q && q.checkin);
    if (!ck || ck.active === false) return '';
    const credit = wbCheckinFallbackCredit(ck, engine);
    const streakTxt = formatWbCheckinProgress(ck);
    const bonusTxt = wbCheckinBonusText(ck);
    const tagTitle = ck.last_message ? ` title="${escapeHtml(ck.last_message)}"` : '';
    const mainAcct = acct.account_id || q?.active_account_id || '';
    const leftBadge = ck.today_checked_in
      ? `<span class="subtle-tag is-ok"${tagTitle}>✓ 今日 +${credit} 积分已领${escapeHtml(bonusTxt)}${escapeHtml(streakTxt)}</span>`
      : `<span class="subtle-tag"${tagTitle}>今日 +${credit} 积分待领${escapeHtml(streakTxt)}</span>`;
    const autoTxt = ck.auto_enabled
      ? (ck.in_use_pending && !ck.today_checked_in ? '自动领: 开启 / 使用中将签' : '自动领: 开启' + (ck.next_run_label ? ' / 未用随机 ' + ck.next_run_label : ''))
      : '自动领: 已关闭';
    return `<div class="wb-checkin-bar usage-checkin-bar">
      <div class="wb-checkin-left">${leftBadge}</div>
      <div class="wb-checkin-right"><button type="button" class="soft-btn is-sm" data-wb-toggle="${ck.auto_enabled ? '0' : '1'}" data-wb-acct="${escapeHtml(mainAcct)}" data-wb-engine="${escapeHtml(engine)}" title="当天使用该账号时在使用过程中自动签到，未使用时按随机时间兜底">${escapeHtml(autoTxt)}</button></div>
    </div>${ck.paused_reason ? `<div class="quota-note" style="color:var(--warn);">风控保护: ${escapeHtml(ck.paused_reason)}</div>` : ''}`;
  }
  // 账号周期消耗契约解析：优先账号级 cycle_usage，单账号回退配额级 cycle_usage；仅接受 exact / estimated。
  function resolveAccountCycleUsage(acct, q) {
    const raw = acct?.cycle_usage != null ? acct.cycle_usage : q?.cycle_usage;
    if (!raw || typeof raw !== 'object') return null;
    const mode = String(raw.mode || '');
    if (mode !== 'exact' && mode !== 'estimated') return null;
    return raw;
  }
  // 收集单模型限流的精确周期条目：优先活跃冷却上的 cd.cycle_usage，再回退 cycleUsage.by_model / 单模型 cycleUsage。
  function collectModelCycleEntries(cooldowns, cycleUsage) {
    const entries = [];
    const seen = new Set();
    const push = (cu, fallbackModel) => {
      if (!cu || typeof cu !== 'object') return;
      if (cu.mode && cu.mode !== 'exact') return;
      if (String(cu.scope || 'account') !== 'model') return;
      const model = String(cu.model || fallbackModel || '').trim();
      if (!model) return;
      const key = `${model}|${cu.bucket || ''}|${Number(cu.since_ts) || 0}`;
      if (seen.has(key)) return;
      seen.add(key);
      entries.push({...cu, scope: 'model', model});
    };
    if (Array.isArray(cooldowns)) {
      for (const cd of cooldowns) {
        if (cd && typeof cd === 'object' && cd.cycle_usage) push(cd.cycle_usage, cd.model);
      }
    }
    if (!entries.length && cycleUsage?.mode === 'exact' && cycleUsage.scope === 'model' && Array.isArray(cycleUsage.by_model)) {
      for (const item of cycleUsage.by_model) {
        if (item && typeof item === 'object') push({...item, scope: 'model'}, item.model);
      }
    }
    if (!entries.length && cycleUsage?.mode === 'exact' && cycleUsage.scope === 'model' && cycleUsage.model) {
      push(cycleUsage, cycleUsage.model);
    }
    return entries;
  }
  // 周期窗口统一按东八区 UTC+8 格式化到分钟：'MM-DD HH:mm 起' 或 'MM-DD HH:mm ~ MM-DD HH:mm'。
  function formatCycleWindowRangeCn(sinceTs, untilTs) {
    const fmt = ts => {
      const sec = Number(ts);
      if (!Number.isFinite(sec) || sec <= 0) return '';
      const date = new Date(sec * 1000 + 8 * 3600 * 1000);
      const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(date.getUTCDate()).padStart(2, '0');
      const hh = String(date.getUTCHours()).padStart(2, '0');
      const mi = String(date.getUTCMinutes()).padStart(2, '0');
      return `${mm}-${dd} ${hh}:${mi}`;
    };
    const since = fmt(sinceTs);
    const until = fmt(untilTs);
    if (!since) return '';
    return until ? `${since} ~ ${until}` : `${since} 起`;
  }
  // 东八区短时间（MM-DD HH:mm），用于 429 重置点与周期起止展示。
  function formatCycleTimeCn(ts) {
    const text = formatCycleWindowRangeCn(ts, null);
    return text ? text.replace(/\s*起$/, '') : '';
  }
  function cooldownUntilTimestamp(cd) {
    const ms = quotaTimestamp(cd?.until ?? cd?.until_iso);
    return ms === null ? null : ms / 1000;
  }
  function renderAccountConsumptionStrip({todayKey, todayUsage, cycleUsage, cdState = null, cooldowns = null, engine = '', acct = null, quota = null, colorMap = null} = {}) {
    const today = todayUsage || {};
    const todayTokens = positive(today.total_tokens);
    const todayCalls = positive(today.calls);
    const todayCost = positive(today.cost_usd);
    const todayInput = positive(today.input_tokens);
    const todayCached = Math.min(todayInput, positive(today.cached_tokens));
    const todayOutput = positive(today.output_tokens);
    const todayReasoning = positive(today.reasoning_tokens);
    const todayMeta = `${todayCalls} 次调用 · 约 ${fmtUsd(todayCost)}`;
    // 右上角缓存命中率胶囊：仅在有输入词元记录时展示；高命中柔和绿调，中低保持中性灰态避免与 429 告警撞色。
    const todayCachePct = todayInput > 0 ? modelCacheHitPct(today) : null;
    const todayCacheTone = todayCachePct != null && todayCachePct >= 85 ? ' is-high' : '';
    const todayCacheTitle = todayCachePct != null
      ? `缓存命中 ${fmtTokens(todayCached)} / 输入 ${fmtTokens(todayInput)}（${fmtCacheHitPct(todayCachePct)}）`
      : '';
    const todayPillHtml = todayCachePct != null
      ? `<span class="usage-today-pill${todayCacheTone} mono" title="${escapeHtml(todayCacheTitle)}">缓存 ${escapeHtml(fmtCacheHitPct(todayCachePct))}</span>`
      : '';
    // 今日输入 / 缓存 / 输出（及思考）词元拆分格；零消耗时不渲染冗余 0 值。
    const hasTodayIo = todayTokens > 0 && (todayInput > 0 || todayCached > 0 || todayOutput > 0 || todayReasoning > 0);
    let todayIoHtml = '';
    if (hasTodayIo) {
      const ioItems = [
        `<span class="usage-today-io-item is-in" title="${escapeHtml(`输入 Token ${fmtTokens(todayInput)}（含缓存命中 ${fmtTokens(todayCached)}）`)}"><span class="usage-io-k"><i class="usage-io-dot" aria-hidden="true"></i>输入</span><b class="usage-io-v mono">${escapeHtml(fmtTokens(todayInput))}</b></span>`,
        `<span class="usage-today-io-item is-cache" title="${escapeHtml(`缓存命中 Token ${fmtTokens(todayCached)}（复用已有上下文前缀）`)}"><span class="usage-io-k"><i class="usage-io-dot" aria-hidden="true"></i>缓存</span><b class="usage-io-v mono">${escapeHtml(fmtTokens(todayCached))}</b></span>`,
        `<span class="usage-today-io-item is-out" title="${escapeHtml(`输出 Token ${fmtTokens(todayOutput)}`)}"><span class="usage-io-k"><i class="usage-io-dot" aria-hidden="true"></i>输出</span><b class="usage-io-v mono">${escapeHtml(fmtTokens(todayOutput))}</b></span>`,
      ];
      const ioTitleParts = [
        `输入 ${fmtTokens(todayInput)}（含缓存命中 ${fmtTokens(todayCached)}）`,
        `输出 ${fmtTokens(todayOutput)}`,
      ];
      if (todayReasoning > 0) {
        ioItems.push(`<span class="usage-today-io-item is-think" title="${escapeHtml(`思考推理 Token ${fmtTokens(todayReasoning)}（模型思维链消耗）`)}"><span class="usage-io-k"><i class="usage-io-dot" aria-hidden="true"></i>思考</span><b class="usage-io-v mono">${escapeHtml(fmtTokens(todayReasoning))}</b></span>`);
        ioTitleParts.push(`思考推理 ${fmtTokens(todayReasoning)}`);
      }
      todayIoHtml = `<div class="usage-today-io mono${todayReasoning > 0 ? ' has-reasoning' : ''}" title="${escapeHtml(ioTitleParts.join(' · '))}">${ioItems.join('')}</div>`;
    }
    // 今日主力模型占比细条与底栏摘要，色板与下方模型消耗明细表共用同一映射。
    const rawTodayModels = Array.isArray(today.models) ? normalizeUsageModels(today.models) : [];
    const todayModels = rawTodayModels.filter(item => positive(item.total_tokens) > 0);
    const todayModelsSum = todayModels.reduce((sum, item) => sum + positive(item.total_tokens), 0);
    let todayModelBarHtml = '';
    let todayFootLeftHtml = '';
    if (todayTokens > 0 && todayModels.length && todayModelsSum > 0) {
      const resolvedColors = colorMap || buildModelColorMap(todayModels);
      const accountId = acct ? workbenchAccountId(acct) : '';
      const site = String(quota?.site || acct?.site || '');
      const fmtShare = pct => (pct >= 10 || Number.isInteger(pct) ? String(Math.round(pct)) : pct.toFixed(1));
      const segments = todayModels.map(item => {
        const rawModel = String(item.model || '默认');
        const friendly = formatFriendlyModelName(rawModel);
        const share = positive(item.total_tokens) * 100 / todayModelsSum;
        const color = usageModelColor(rawModel, resolvedColors);
        const billing = resolveUsageModelBilling(rawModel, {engine, accountId, site, modelRow: item});
        const segTitle = [
          friendly,
          rawModel !== friendly ? `(${rawModel})` : '',
          billing ? billing.text : '',
          `${fmtTokens(item.total_tokens)} (${share.toFixed(1)}%)`,
        ].filter(Boolean).join(' ');
        return {rawModel, friendly, share, shareTxt: fmtShare(share), color, segTitle, tokens: positive(item.total_tokens)};
      });
      todayModelBarHtml = `<div class="usage-today-bar" aria-label="今日模型消耗占比">${segments.map(seg => `<i style="flex:${Math.max(seg.share, 1).toFixed(2)} 1 0%;background:${escapeHtml(seg.color)}" title="${escapeHtml(seg.segTitle)}"></i>`).join('')}</div>`;
      const topSeg = segments[0];
      const extraCount = segments.length - 1;
      const topItemHtml = `<span class="usage-today-top-item"><i class="usage-today-dot" style="background:${escapeHtml(topSeg.color)}"></i><span class="usage-today-top-name">${escapeHtml(topSeg.friendly)}</span><b class="mono">${escapeHtml(topSeg.shareTxt)}%</b></span>${extraCount > 0 ? `<span class="usage-today-top-more mono">+${extraCount}</span>` : ''}`;
      const fullTopTitle = segments.map(seg => `${seg.friendly} ${seg.shareTxt}%（${fmtTokens(seg.tokens)}）`).join(' · ');
      todayFootLeftHtml = `<span class="usage-today-top" title="${escapeHtml(fullTopTitle)}">${topItemHtml}</span>`;
    }
    const todayFootHtml = todayFootLeftHtml
      ? `${todayFootLeftHtml}<span class="usage-today-since">今日 00:00 起</span>`
      : '<span>今日 00:00 起</span>';
    const todayCard = `<div class="usage-consume-card is-today" data-usage-today-key="${escapeHtml(todayKey || '')}">
      <div class="usage-consume-head">
        <span class="usage-consume-label" title="今日消耗">今日消耗</span>${todayPillHtml}
      </div>
      <div class="usage-consume-value mono">${fmtTokens(todayTokens)}</div>
      <div class="usage-consume-meta mono" title="${escapeHtml(todayMeta)}">${escapeHtml(todayMeta)}</div>
      ${todayIoHtml}
      ${todayModelBarHtml}
      <div class="usage-consume-foot">
        ${todayFootHtml}
      </div>
    </div>`;
    let cycleCard = '';
    const limited = cdState?.anyLimited === true;
    const accountLimited = cdState?.accountLimited === true;
    const partialLimited = limited && !accountLimited;
    if (limited) {
      // 429 限流态：无论周期消耗是否已返回，右卡都固定渲染并融合限流模型、倒计时与周期区间。
      const cooldownList = Array.isArray(cooldowns) && cooldowns.length
        ? cooldowns
        : (Array.isArray(cdState?.cooldowns) ? cdState.cooldowns : []);
      const exactCycle = cycleUsage?.mode === 'exact' ? cycleUsage : null;
      const modelEntries = partialLimited ? collectModelCycleEntries(cooldownList, cycleUsage) : [];
      const primaryCd = cdState?.primary || cooldownList[0] || null;
      const exactModelCycle = exactCycle && String(exactCycle.scope || 'account') === 'model' ? exactCycle : null;
      const preferredModelKey = String(exactCycle?.model || '').trim().toLowerCase();
      const primaryEntry = (preferredModelKey
        && modelEntries.find(entry => String(entry.model || '').trim().toLowerCase() === preferredModelKey))
        || modelEntries[0] || null;
      const mainEntry = primaryEntry || exactModelCycle || exactCycle || null;
      const hasExact = Boolean(mainEntry && (!mainEntry.mode || mainEntry.mode === 'exact'));
      const tokens = hasExact ? positive(mainEntry.total_tokens) : null;
      const calls = hasExact ? positive(mainEntry.calls) : 0;
      const cost = hasExact ? positive(mainEntry.cost_usd) : 0;
      // 汇总限流模型原始标识，保留原始模型 ID 供悬停查看。
      const rawModels = [];
      const seenModels = new Set();
      const pushRawModel = value => {
        const raw = String(value || '').trim();
        if (!raw) return;
        const key = raw.toLowerCase();
        if (seenModels.has(key)) return;
        seenModels.add(key);
        rawModels.push(raw);
      };
      if (partialLimited) {
        if (exactModelCycle) pushRawModel(exactModelCycle.model);
        for (const entry of modelEntries) pushRawModel(entry.model);
        for (const cd of cooldownList) {
          if (getCooldownScope(cd) !== 'model') continue;
          const bucket = String(cd.bucket || '').trim();
          pushRawModel(cd.model || (bucket.toLowerCase() !== 'all' ? bucket : ''));
        }
        for (const key of cdState?.modelKeys || []) pushRawModel(key);
      } else if (exactCycle?.model) {
        pushRawModel(exactCycle.model);
      } else if (primaryCd && getCooldownScope(primaryCd) === 'model') {
        pushRawModel(primaryCd.model || primaryCd.bucket);
      }
      const primaryRawModel = rawModels[0] || '';
      const primaryModelName = primaryRawModel
        ? formatFriendlyModelName(primaryRawModel)
        : (partialLimited ? (cdState?.modelTitles?.[0] || '部分模型') : '');
      // 解析重置时间、起算时间与限流窗口；WorkBuddy 家族缺省按 24h 回推周期起点。
      const pickTs = (...values) => {
        for (const value of values) {
          const num = Number(value);
          if (Number.isFinite(num) && num > 0) return num;
        }
        return null;
      };
      let untilTs = pickTs(
        primaryEntry?.until_ts,
        exactModelCycle?.until_ts,
        mainEntry?.until_ts,
        cooldownUntilTimestamp(primaryCd)
      );
      let sinceTs = pickTs(
        primaryEntry?.since_ts,
        exactModelCycle?.since_ts,
        mainEntry?.since_ts,
        exactCycle?.since_ts
      );
      const wbFamily = uiWorkbuddyFamily(engine);
      if (!sinceTs && untilTs && wbFamily) sinceTs = untilTs - 86400;
      if (!untilTs && sinceTs && hasExact) {
        const windowHours = Number(mainEntry?.window_hours ?? exactCycle?.window_hours);
        if (Number.isFinite(windowHours) && windowHours > 0) untilTs = sinceTs + windowHours * 3600;
        else if (wbFamily) untilTs = sinceTs + 86400;
      }
      const windowHours = Number(mainEntry?.window_hours ?? exactCycle?.window_hours);
      let windowLabel = String(primaryEntry?.window_label || mainEntry?.window_label || exactCycle?.window_label || '').trim();
      if (!windowLabel && untilTs && wbFamily) windowLabel = '24h 限流周期';
      if (!windowLabel && Number.isFinite(windowHours) && windowHours > 0) windowLabel = `${windowHours}h 限流周期`;
      if (!windowLabel) windowLabel = '限流周期';
      const rangeText = sinceTs && untilTs
        ? formatCycleWindowRangeCn(sinceTs, untilTs)
        : (sinceTs ? formatCycleWindowRangeCn(sinceTs, null) : '');
      const remainText = cooldownRemainingText(primaryCd);
      const badgeText = remainText || windowLabel;
      const badgeClass = remainText ? 'usage-consume-tag is-cd' : 'usage-consume-tag';
      const badgeTitle = remainText ? windowLabel : windowLabel;
      const labelText = partialLimited ? '部分模型 429 · 本周期消耗' : '整号 429 · 本周期消耗';
      const callsCostText = hasExact ? `${calls} 次调用 · 约 ${fmtUsd(cost)}` : '';
      let metaHtml = '';
      let metaTitle = '';
      if (partialLimited) {
        const rawListText = rawModels.join('、');
        if (hasExact) {
          metaHtml = `限流 ${escapeHtml(primaryModelName)}（其余可用） · ${escapeHtml(callsCostText)}`;
          metaTitle = [rawListText ? `模型 ${rawListText}` : '', '仅限流模型受影响，其余/付费模型仍可用', callsCostText].filter(Boolean).join(' · ');
        } else {
          metaHtml = `限流 ${escapeHtml(primaryModelName)} · 其余/付费模型仍可用`;
          metaTitle = [rawListText ? `模型 ${rawListText}` : '', '仅限流模型受影响，其余/付费模型仍可用'].filter(Boolean).join(' · ');
        }
      } else {
        const triggerRaw = String(exactCycle?.model || primaryRawModel || '').trim();
        const triggerName = triggerRaw ? formatFriendlyModelName(triggerRaw) : '';
        const triggerText = triggerName ? ` · 触发模型 ${escapeHtml(triggerName)}` : '';
        if (hasExact) {
          metaHtml = `整号限流冷却中${triggerText} · ${escapeHtml(callsCostText)}`;
          metaTitle = [triggerRaw ? `触发模型 ${triggerRaw}` : '', '整号 429 限流冷却中', callsCostText].filter(Boolean).join(' · ');
        } else {
          metaHtml = `整号限流冷却中${triggerText}`;
          metaTitle = [triggerRaw ? `触发模型 ${triggerRaw}` : '', '整号 429 限流冷却中'].filter(Boolean).join(' · ');
        }
      }
      // 多模型同时 429 时保留紧凑胶囊列，逐项展示模型名、剩余时间与各自周期 Token。
      let modelsRow = '';
      if (partialLimited) {
        const cdByModel = new Map();
        for (const cd of cooldownList) {
          if (getCooldownScope(cd) !== 'model') continue;
          const bucket = String(cd.bucket || '').trim();
          const raw = String(cd.model || (bucket.toLowerCase() !== 'all' ? bucket : '')).trim();
          if (!raw) continue;
          const key = raw.toLowerCase();
          if (!cdByModel.has(key) || cooldownRemainingSeconds(cd) < cooldownRemainingSeconds(cdByModel.get(key))) {
            cdByModel.set(key, cd);
          }
        }
        const entryByModel = new Map();
        for (const entry of modelEntries) {
          const key = String(entry.model || '').trim().toLowerCase();
          if (key && !entryByModel.has(key)) entryByModel.set(key, entry);
        }
        const rawList = [];
        const seenRaw = new Set();
        for (const candidate of [...rawModels, ...cdByModel.keys(), ...entryByModel.keys()]) {
          const raw = String(candidate || '').trim();
          if (!raw) continue;
          const lower = raw.toLowerCase();
          if (seenRaw.has(lower)) continue;
          seenRaw.add(lower);
          rawList.push(raw);
        }
        if (rawList.length > 1) {
          modelsRow = `<div class="usage-consume-models mono">${rawList.map(raw => {
            const key = raw.toLowerCase();
            const entry = entryByModel.get(key) || null;
            const cd = cdByModel.get(key) || null;
            const friendly = formatFriendlyModelName(raw);
            const itemRemain = cooldownRemainingText(cd);
            const itemTokens = entry && (!entry.mode || entry.mode === 'exact') ? positive(entry.total_tokens) : null;
            const itemTokensText = itemTokens != null ? fmtTokens(itemTokens) : '—';
            const itemRange = entry ? formatCycleWindowRangeCn(entry.since_ts, entry.until_ts) : '';
            const itemTitle = [
              raw,
              itemRange,
              itemRemain,
              itemTokens != null ? `本周期已用 ${fmtTokens(itemTokens)}` : '周期消耗待同步',
            ].filter(Boolean).join(' · ');
            return `<span class="usage-consume-model-item" title="${escapeHtml(itemTitle)}">${escapeHtml(friendly)}${itemRemain ? ` <em class="usage-consume-model-cd mono">${escapeHtml(itemRemain)}</em>` : ''} <b class="mono">${escapeHtml(itemTokensText)}</b></span>`;
          }).join('')}</div>`;
        }
      }
      const footLeft = rangeText
        ? `<span class="mono" title="429 消耗周期起止时间（UTC+8）">周期 ${escapeHtml(rangeText)}</span>`
        : (untilTs
          ? `<span class="mono" title="429 重置时间（UTC+8）">重置 ${escapeHtml(formatCycleTimeCn(untilTs))}</span>`
          : '<span>限流周期起止时间待同步</span>');
      const footRightParts = [];
      if (windowLabel) footRightParts.push(`<span title="${escapeHtml(windowLabel)}">${escapeHtml(windowLabel)}</span>`);
      if (untilTs && rangeText) {
        footRightParts.push(`<span class="mono" title="429 重置时间（UTC+8）">重置 ${escapeHtml(formatCycleTimeCn(untilTs))}</span>`);
      }
      const footRight = footRightParts.length
        ? `<span class="usage-consume-foot-right">${footRightParts.join('')}</span>`
        : '';
      cycleCard = `<div class="usage-consume-card is-cycle is-exact is-rate-limited ${accountLimited ? 'is-err' : 'is-partial'}" role="status">
        <div class="usage-consume-head">
          <span class="usage-consume-label" title="${escapeHtml(labelText)}">${escapeHtml(labelText)}</span>
          <span class="${badgeClass}"${badgeTitle ? ` title="${escapeHtml(badgeTitle)}"` : ''}>${escapeHtml(badgeText)}</span>
        </div>
        <div class="usage-consume-value mono">${tokens != null ? escapeHtml(fmtTokens(tokens)) : '—'}</div>
        <div class="usage-consume-meta mono"${metaTitle ? ` title="${escapeHtml(metaTitle)}"` : ''}>${metaHtml}</div>
        <div class="usage-consume-foot mono">${footLeft}${footRight}</div>
        ${modelsRow}
      </div>`;
    } else if (cycleUsage) {
      const tokens = positive(cycleUsage.total_tokens);
      const calls = positive(cycleUsage.calls);
      const cost = positive(cycleUsage.cost_usd);
      if (cycleUsage.mode === 'exact') {
        const windowLabel = String(cycleUsage.window_label || '').trim() || '限流周期';
        const rangeText = formatCycleWindowRangeCn(cycleUsage.since_ts, cycleUsage.until_ts);
        const exactMeta = `${calls} 次调用 · 约 ${fmtUsd(cost)}`;
        const scopeKind = String(cycleUsage.scope || 'account');
        const rawScopeModel = String(cycleUsage.model || '').trim();
        const byModel = Array.isArray(cycleUsage.by_model)
          ? cycleUsage.by_model.filter(item => item && typeof item === 'object' && String(item.model || '').trim())
          : [];
        if (scopeKind === 'model' && rawScopeModel) {
          const multiModel = byModel.length > 1;
          const primary = multiModel
            ? (byModel.find(item => String(item.model || '').trim().toLowerCase() === rawScopeModel.toLowerCase()) || byModel[0])
            : null;
          const mainModel = String((primary && primary.model) || rawScopeModel).trim();
          const mainFriendly = formatFriendlyModelName(mainModel);
          const mainTokens = primary ? positive(primary.total_tokens) : tokens;
          const mainCalls = primary ? positive(primary.calls) : calls;
          const mainCost = primary ? positive(primary.cost_usd) : cost;
          const mainWindowLabel = String((primary && primary.window_label) || windowLabel).trim() || '限流周期';
          const mainRangeText = primary
            ? formatCycleWindowRangeCn(primary.since_ts ?? cycleUsage.since_ts, primary.until_ts ?? cycleUsage.until_ts)
            : rangeText;
          const scopeTitle = `${mainModel} · 仅该模型限流周期统计${mainWindowLabel ? ` · ${mainWindowLabel}` : ''}`;
          const modelsRow = multiModel
            ? `<div class="usage-consume-models mono">${byModel.map(item => {
                const rawModel = String(item.model || '').trim();
                const friendly = formatFriendlyModelName(rawModel);
                const itemRange = formatCycleWindowRangeCn(item.since_ts, item.until_ts);
                const itemCalls = positive(item.calls);
                const itemCost = positive(item.cost_usd);
                const itemTitle = [rawModel, itemRange || String(item.window_label || '').trim(), `${itemCalls} 次调用`, `约 ${fmtUsd(itemCost)}`].filter(Boolean).join(' · ');
                return `<span class="usage-consume-model-item" title="${escapeHtml(itemTitle)}">${escapeHtml(friendly)} <b class="mono">${escapeHtml(fmtTokens(positive(item.total_tokens)))}</b></span>`;
              }).join('')}</div>`
            : '';
          cycleCard = `<div class="usage-consume-card is-cycle is-exact">
            <div class="usage-consume-head">
              <span class="usage-consume-label" title="本周期消耗">本周期消耗</span>
              <span class="usage-consume-tag" title="${escapeHtml(mainWindowLabel)}">${escapeHtml(mainWindowLabel)}</span>
            </div>
            <div class="usage-consume-value mono">${fmtTokens(mainTokens)}</div>
            <div class="usage-consume-meta usage-consume-scope mono" title="${escapeHtml(scopeTitle)}">仅 <span class="usage-consume-scope-model">${escapeHtml(mainFriendly)}</span> · ${escapeHtml(mainCalls)} 次调用 · 约 ${escapeHtml(fmtUsd(mainCost))}</div>
            <div class="usage-consume-foot">${mainRangeText ? `<span class="mono" title="本周期起止时间（UTC+8）">${escapeHtml(mainRangeText)}</span>` : ''}</div>
            ${modelsRow}
          </div>`;
        } else {
          cycleCard = `<div class="usage-consume-card is-cycle is-exact">
          <div class="usage-consume-head">
            <span class="usage-consume-label" title="本周期消耗">本周期消耗</span>
            <span class="usage-consume-tag" title="${escapeHtml(windowLabel)}">${escapeHtml(windowLabel)}</span>
          </div>
          <div class="usage-consume-value mono">${fmtTokens(tokens)}</div>
          <div class="usage-consume-meta mono" title="${escapeHtml(exactMeta)}">${escapeHtml(exactMeta)}</div>
          <div class="usage-consume-foot">${rangeText ? `<span class="mono" title="本周期起止时间（UTC+8）">${escapeHtml(rangeText)}</span>` : ''}</div>
        </div>`;
        }
      } else if (cycleUsage.mode === 'estimated') {
        const sinceText = formatCycleWindowRangeCn(cycleUsage.since_ts, null);
        const wbFreeOnly = uiWorkbuddyFamily(engine);
        const estimatedMeta = wbFreeOnly ? `${calls} 次调用 · 0× 限免不含付费` : `${calls} 次调用`;
        const estimatedTitle = wbFreeOnly ? `${calls} 次调用 · 统计 0× 限免模型，不含付费积分消耗` : estimatedMeta;
        cycleCard = `<div class="usage-consume-card is-cycle is-estimated">
          <div class="usage-consume-head">
            <span class="usage-consume-label" title="近 24h 消耗">近 24h 消耗</span>
            <span class="usage-consume-tag is-soft" title="当前未触发 429，按近 24 小时滚动窗口推算">预估周期</span>
          </div>
          <div class="usage-consume-value mono">${fmtTokens(tokens)}</div>
          <div class="usage-consume-meta mono" title="${escapeHtml(estimatedTitle)}">${escapeHtml(estimatedMeta)}</div>
          <div class="usage-consume-foot">${sinceText ? `<span class="mono" title="起算时间（UTC+8）">${escapeHtml(sinceText)}</span>` : '<span>近 24 小时滚动窗口</span>'}</div>
        </div>`;
      }
    }
    const single = !cycleCard;
    const layoutAttr = !single && limited ? ' data-strip-layout="weighted"' : '';
    return `<div class="usage-acct-consumption-strip${single ? ' is-single' : ''}"${layoutAttr}>${todayCard}${cycleCard}</div>`;
  }
  function usageModelSiteFromState(engine, accountId) {
    const target = String(engine || '').trim();
    const aid = String(accountId || '').trim();
    const group = state.engineAccounts?.[target];
    const items = Array.isArray(group?.items) ? group.items : [];
    if (aid) {
      const item = items.find(row => row && String(row.id ?? row.account_id ?? '').trim() === aid);
      if (item?.site) return String(item.site);
    } else if (group?.active_site) return String(group.active_site);
    const quotaAccounts = state.accountQuotas?.[target]?.accounts;
    if (aid && Array.isArray(quotaAccounts)) {
      const hit = quotaAccounts.find(row => row && String(row.account_id ?? row.id ?? '').trim() === aid);
      if (hit?.site) return String(hit.site);
    }
    const cacheQuotas = Array.isArray(state.usageCache?.quotas) ? state.usageCache.quotas : [];
    for (const q of cacheQuotas) {
      if (!q || String(q.engine || '').trim() !== target) continue;
      if (aid) {
        const pool = [...(Array.isArray(q.accounts_quotas) ? q.accounts_quotas : []), ...(Array.isArray(q.accounts) ? q.accounts : [])];
        const hit = pool.find(row => row && String(row.account_id ?? row.id ?? '').trim() === aid);
        if (hit?.site) return String(hit.site);
      } else if (q.site) return String(q.site);
    }
    const spec = (Array.isArray(state.engines) ? state.engines : []).find(row => row && String(row.id ?? '').trim() === target);
    if (spec?.active_site) return String(spec.active_site);
    return '';
  }
  function resolveUsageModelBilling(rawModel, options = {}) {
    const raw = String(rawModel ?? '').trim();
    const engine = String(options?.engine ?? '').trim();
    const accountId = String(options?.accountId ?? '').trim();
    const site = String(options?.site ?? '').trim();
    const modelRow = options?.modelRow && typeof options.modelRow === 'object' ? options.modelRow : {};
    const meta = usageBillingMetaFromRow(modelRow);
    let billing = meta.billing;
    let rate = meta.rate;
    let limitedFree = meta.limited_free;
    let rateTag = meta.rate_tag;
    const engineList = Array.isArray(state?.engines) ? state.engines : [];
    const wbFamily = uiWorkbuddyFamily(engine);
    const hasWbCatalog = engineList.some(row => uiWorkbuddyFamily(String(row?.id ?? row?.engine ?? '').trim()));
    const metaMissing = !billing && rate === null && !limitedFree && !rateTag;
    if (metaMissing && raw && (wbFamily || hasWbCatalog)) {
      const targetEngine = wbFamily ? engine : (engine || 'workbuddy');
      const resolvedSite = uiWorkbuddyIntl(targetEngine)
        ? 'International'
        : (site || usageModelSiteFromState(targetEngine, accountId));
      const specs = [];
      const pushSpec = row => { if (row && typeof row === 'object' && !specs.includes(row)) specs.push(row); };
      pushSpec(engineList.find(row => String(row?.id ?? row?.engine ?? '').trim() === targetEngine));
      for (const row of engineList) {
        if (uiWorkbuddyFamily(String(row?.id ?? row?.engine ?? '').trim())) pushSpec(row);
      }
      for (const spec of specs) {
        const tables = [];
        const siteMap = spec?.site_models && typeof spec.site_models === 'object' ? spec.site_models : null;
        if (siteMap) {
          if (resolvedSite && Array.isArray(siteMap[resolvedSite])) tables.push(siteMap[resolvedSite]);
          if (!resolvedSite) {
            for (const list of Object.values(siteMap)) if (Array.isArray(list)) tables.push(list);
          }
        }
        if (Array.isArray(spec?.preset_models)) tables.push(spec.preset_models);
        let matched = null;
        for (const list of tables) {
          for (const entry of list) {
            const id = typeof entry === 'string' ? entry.trim() : String(entry?.id ?? entry?.model ?? entry?.name ?? '').trim();
            if (id && id === raw) { matched = entry; break; }
          }
          if (matched) break;
        }
        if (!matched) continue;
        if (typeof matched === 'object') {
          const entryMeta = usageBillingMetaFromRow({...matched, rate_tag: matched.rate_tag ?? matched.tag});
          if (!billing && entryMeta.billing) billing = entryMeta.billing;
          if (rate === null && entryMeta.rate !== null) rate = entryMeta.rate;
          if (!limitedFree && entryMeta.limited_free) limitedFree = true;
          if (!rateTag && entryMeta.rate_tag) rateTag = entryMeta.rate_tag;
        }
        if (billing || rate !== null || limitedFree || rateTag) break;
      }
    }
    if (billing === 'free' || limitedFree === true || (typeof rate === 'number' && Math.abs(rate) < 1e-9)
      || /^(?:0(?:\.0+)?×\s*限免|免费\s*0×)$/i.test(String(rateTag || '').trim())) {
      return { kind: 'free', text: '免费 0×' };
    }
    if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
      return { kind: 'paid', text: '付费 ' + Number(rate.toPrecision(6)) + '×' };
    }
    if (billing === 'paid') {
      const match = String(rateTag || '').trim().match(/^(\d+(?:\.\d+)?)×$/);
      if (match) return { kind: 'paid', text: '付费 ' + match[1] + '×' };
    }
    return null;
  }
  function renderAccountModelSectionHtml({days, scope, selectedDayKey, todayKey, activeUsage, colorMap, engine = '', accountId = '', site = ''}) {
    const scopeModels = activeUsage?.models || [];
    const scopeTotal = positive(activeUsage?.total_tokens);
    const scopeCalls = positive(activeUsage?.calls);
    const scopeCost = positive(activeUsage?.cost_usd);
    const wbFamily = uiWorkbuddyFamily(engine);
    const resolveModelDisplay = (rawModel, modelRow) => {
      const displayName = wbFamily && rawModel && rawModel !== '默认'
        ? rawModel
        : formatFriendlyModelName(rawModel);
      const billing = resolveUsageModelBilling(rawModel, {engine, accountId, site, modelRow});
      return {displayName, billing};
    };
    const scopePill = scope === 'range'
      ? `近 ${days} 天汇总`
      : (selectedDayKey === todayKey ? `今日 · ${selectedDayKey.slice(5)}` : `已选 ${selectedDayKey.slice(5)}`);
    const segBarHtml = scopeModels.length && scopeTotal > 0
      ? `<div class="usage-seg-bar" aria-label="模型消耗占比">${scopeModels.map(model => {
          const share = positive(model.total_tokens) * 100 / scopeTotal;
          const color = usageModelColor(model.model, colorMap);
          const rawModel = String(model.model || '默认');
          const {displayName, billing} = resolveModelDisplay(rawModel, model);
          const titleParts = [displayName, billing ? billing.text : '', `${share.toFixed(1)}%`].filter(Boolean).join(' ');
          return `<i style="width:${share.toFixed(2)}%;background:${escapeHtml(color)}" title="${escapeHtml(titleParts)}"></i>`;
        }).join('')}</div>`
      : '';
    const modelRows = scopeModels.map(model => {
      const share = scopeTotal > 0 ? positive(model.total_tokens) * 100 / scopeTotal : 0;
      const rawModel = String(model.model || '默认');
      const {displayName, billing} = resolveModelDisplay(rawModel, model);
      const billingHtml = billing
        ? `<span class="usage-mt-billing ${billing.kind === 'free' ? 'is-free' : 'is-paid'}">${escapeHtml(billing.text)}</span>`
        : '';
      const color = usageModelColor(rawModel, colorMap);
      const reasoning = positive(model.reasoning_tokens);
      const shareTxt = share >= 10 || Number.isInteger(share) ? String(Math.round(share)) : share.toFixed(1);
      const ioParts = [
        `<span class="usage-mt-io-item is-in" title="${escapeHtml(`输入 Token ${fmtTokens(model.input_tokens)}`)}"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">输入</span> <em>${escapeHtml(fmtTokens(model.input_tokens))}</em></span>`,
        `<span class="usage-mt-io-item is-cache" title="${escapeHtml(`缓存命中 Token ${fmtTokens(model.cached_tokens)}`)}"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">缓存</span> <em>${escapeHtml(fmtTokens(model.cached_tokens))}</em></span>`,
        `<span class="usage-mt-io-item is-out" title="${escapeHtml(`输出 Token ${fmtTokens(model.output_tokens)}`)}"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">输出</span> <em>${escapeHtml(fmtTokens(model.output_tokens))}</em></span>`,
      ];
      // 思考推理为独立上报指标，仅在存在消耗时追加，避免误写成输出子集。
      if (reasoning > 0) ioParts.push(`<span class="usage-mt-io-item is-think" title="${escapeHtml(`思考推理 Token ${fmtTokens(reasoning)}`)}"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">思考</span> <em>${escapeHtml(fmtTokens(reasoning))}</em></span>`);
      const callsTxt = `${positive(model.calls)} 次`;
      const costTxt = fmtUsd(positive(model.cost_usd));
      return `<div class="usage-mt-row">
        <div class="usage-mt-model-cell">
          <div class="usage-mt-model-main"><span class="usage-swatch" style="background:${escapeHtml(color)}"></span><span class="usage-mt-name" title="${escapeHtml(rawModel)}">${escapeHtml(displayName)}</span>${billingHtml}<span class="usage-mt-share-inline mono">${escapeHtml(shareTxt)}%</span></div>
          <div class="usage-mt-io mono">${ioParts.join('')}</div>
        </div>
        <span class="usage-mt-pct mono">${escapeHtml(shareTxt)}%</span>
        <span class="usage-mt-tot mono">${fmtTokens(model.total_tokens)}</span>
        <span class="usage-mt-calls mono">${escapeHtml(callsTxt)}</span>
        <span class="usage-mt-cost mono">${escapeHtml(costTxt)}</span>
      </div>`;
    }).join('');
    const emptyDay = scope === 'day' && !scopeModels.length && scopeTotal <= 0;
    const modelTableHtml = emptyDay
      ? `<div class="usage-model-empty"><span>${selectedDayKey === todayKey ? '今日' : selectedDayKey.slice(5)} 暂无模型消耗记录</span><button type="button" class="soft-btn is-sm usage-btn" data-usage-acct-scope="range">返回近 ${days} 天汇总</button></div>`
      : (scopeModels.length
        ? `<div class="usage-model-tbl"><div class="usage-mt-head"><span>模型与拆分</span><span class="is-right">占比</span><span class="is-right">总 Token</span><span class="is-right">调用</span><span class="is-right" title="按官方单价折算的等效费用">费用</span></div>${modelRows}</div>`
        : `<div class="usage-model-empty"><span>${scope === 'range' ? `近 ${days} 天暂无模型消耗记录` : '暂无模型消耗记录'}</span></div>`);
    return `<section class="usage-model-sec" aria-label="模型消耗明细">
      <div class="usage-ms-head">
        <div class="usage-ms-left">
          <strong class="usage-ms-title">模型消耗明细</strong>
          <span class="usage-ms-pill trend-selected${scope === 'range' ? ' is-summary' : ''}" aria-live="polite">${escapeHtml(scopePill)}</span>
          ${scope === 'day' ? '<button type="button" class="usage-ms-reset trend-today" data-usage-acct-scope="range">返回汇总</button>' : ''}
        </div>
        <span class="usage-ms-sum mono">${fmtTokens(scopeTotal)} tok · ${scopeCalls} 次 · 约 ${fmtUsd(scopeCost)}</span>
      </div>
      ${segBarHtml}
      ${modelTableHtml}
    </section>`;
  }
  // 单账号详情头部副文案统一生成，供整块渲染与切天数局部更新共用。
  function usageAccountDetailSubText(entry, acct, q, resolvedEngine, name, loggedIn) {
    const subParts = [];
    const seenSubParts = new Set([String(name || '').trim().toLowerCase()].filter(Boolean));
    const pushSubPart = value => {
      const text = String(value ?? '').trim();
      if (!text) return;
      const key = text.toLowerCase();
      if (seenSubParts.has(key)) return;
      seenSubParts.add(key);
      subParts.push(text);
    };
    if (acct.account) pushSubPart(acct.account);
    else if (acct.account_label) pushSubPart(acct.account_label);
    pushSubPart(acct.plan);
    if (uiWorkbuddyFamily(resolvedEngine)) {
      const exitId = String(acct.exit_id || (engineGroup(resolvedEngine)?.items || []).find(row => row && row.id === acct.account_id)?.exit_id || '').trim();
      if (exitId) {
        const ex = (state.exits || []).find(row => row && row.id === exitId);
        const exitLabel = ex ? (typeof exitDisplayShortName === 'function' ? exitDisplayShortName(ex) : ex.name) : exitId;
        pushSubPart(`出口 ${exitLabel}`);
      }
    }
    const updatedRaw = acct.updated_at ?? q?.updated_at;
    if (quotaTimestamp(updatedRaw) !== null) pushSubPart(formatRelativeMinutes(updatedRaw));
    if (!subParts.length) pushSubPart(loggedIn ? '已登录' : '未登录');
    return subParts.join(' · ');
  }
  function renderUsageAccountDetail(data, engine, accountId, model) {
    const found = findWorkbenchAccount(data, engine, accountId, model);
    if (!found) return renderUsageOverviewDetail(data, model);
    const {entry, acct} = found;
    const q = entry.quota;
    const resolvedEngine = entry.engine;
    const resolvedId = workbenchAccountId(acct);
    const loggedIn = acct.logged_in === true;
    const name = workbenchAccountDisplayName(resolvedEngine, acct);
    const todayKey = getTodayDateKeyCn();
    const days = usageAnalyticsWindowDays(currentUsageAnalytics(data), state.usageDays);
    const series = getAccountDailySeries(data, resolvedEngine, resolvedId, days);
    const rangeUsage = getAccountRangeUsage(data, resolvedEngine, resolvedId, days);
    const colorMap = buildModelColorMap(rangeUsage.models);
    const wantedDayKey = normalizeUsageDayKey(state.usageAcctDay, todayKey);
    const isDayScope = state.usageAcctScope === 'day' && Boolean(wantedDayKey) && series.some(day => day.dateKey === wantedDayKey);
    const scope = isDayScope ? 'day' : 'range';
    const selectedDayKey = isDayScope ? wantedDayKey : '';
    const dayUsage = isDayScope
      ? (series.find(day => day.dateKey === selectedDayKey) || getAccountDayUsage(data, resolvedEngine, resolvedId, selectedDayKey))
      : null;
    const activeUsage = scope === 'range' ? rangeUsage : dayUsage;
    const todayUsage = getAccountDayUsage(data, resolvedEngine, resolvedId, todayKey);
    const cycleUsage = resolveAccountCycleUsage(acct, q);
    const tags = [];
    if (loggedIn && acct.is_active) tags.push('<span class="usage-tag is-ok">当前</span>');
    const subagent = typeof resolveUsageSubagentAccount === 'function' ? resolveUsageSubagentAccount(resolvedEngine, entry.accounts) : null;
    if (!acct.is_active && subagent && String(subagent.account_id || '') === String(acct.account_id || '')) tags.push('<span class="usage-tag is-accent">子代理</span>');
    const accountCooldowns = collectAccountCooldowns(data, resolvedEngine, q, acct);
    const cdState = getAccountCooldownState(acct, accountCooldowns);
    const acctSnap = accountQuotaSnapshot(resolvedEngine, q, acct, model?.providers);
    const wbNativeCredits = isWorkbuddyNativeCredits(resolvedEngine, acct, acctSnap);
    const rateLimited = cdState.anyLimited;
    if (cdState.accountLimited) tags.push('<span class="usage-tag is-err">整号 429</span>');
    else if (cdState.partialLimited) tags.push('<span class="usage-tag is-warn">部分 429</span>');
    if (loggedIn && acctSnap?.exhausted) {
      tags.push(`<span class="usage-tag is-err">${wbNativeCredits ? '积分已用完' : '已用完'}</span>`);
    }
    if (!loggedIn) tags.push('<span class="usage-tag">未登录</span>');
    const subText = usageAccountDetailSubText(entry, acct, q, resolvedEngine, name, loggedIn);
    const actions = [];
    if (entry.accounts.length > 1 && !acct.is_active) {
      actions.push(`<button type="button" class="soft-btn is-sm" data-usage-switch-acct="${escapeHtml(acct.account_id || '')}" data-engine="${escapeHtml(resolvedEngine)}">切换使用</button>`);
    }
    const combinedQuota = {...q, ...acct, engine: resolvedEngine};
    // 绑定渠道的「↻ 查余额 / 配置余额查询 / 调整预算」已内聚在下方绑定渠道余额卡内，避免同屏头部重复按钮。
    if (canLiveQueryQuota(combinedQuota)) {
      const legacyId = resolvedEngine === 'agy' && (entry.accounts.length <= 1 || acct.is_active);
      actions.push(quotaQueryButton(combinedQuota, acct.account_id || '', legacyId));
    }
    const ck = acct.checkin || (q && q.checkin);
    if (loggedIn && uiCheckinSupported(resolvedEngine) && ck && ck.active !== false && !ck.today_checked_in) {
      const claimId = (entry.accounts.length <= 1 || acct.is_active) ? ' id="wbClaimNowBtn"' : '';
      actions.push(`<button type="button" class="soft-btn is-sm is-accent"${claimId} data-wb-claim-acct="${escapeHtml(acct.account_id || q?.active_account_id || '')}" data-wb-engine="${escapeHtml(resolvedEngine)}">领 +${wbCheckinFallbackCredit(ck, resolvedEngine)}</button>`);
    }
    actions.push(renderAccountLoginAction(resolvedEngine, q, acct, loggedIn));
    if (state.engineAccounts) {
      const accountCount = engineGroup(resolvedEngine)?.items?.length || entry.accounts.length;
      actions.push(`<button type="button" class="soft-btn is-sm" data-manage-accounts="${escapeHtml(resolvedEngine)}">账号管理${accountCount > 1 ? ` (${accountCount})` : ''}</button>`);
    }
    const cooldowns = cdState.cooldowns.length ? cdState.cooldowns : accountCooldowns;
    const quotaError = String(acct.error || q?.error || '').trim();
    const quotaErrorHtml = quotaError
      ? `<div class="quota-note usage-detail-error" role="status" style="color:var(--warn);">${escapeHtml(quotaError)}${acct.stale || q?.stale ? '（以下为上次成功查询结果）' : ''}</div>`
      : '';
    let forecastRows = [];
    try { forecastRows = forecastsForQuota(combinedQuota, data) || []; } catch (_) { forecastRows = []; }
    const quotaSection = renderAccountQuotaSection(data, resolvedEngine, q, acct, loggedIn, forecastRows, model?.providers);
    const checkinSection = renderAccountCheckinSection(resolvedEngine, q, acct, loggedIn);
    // 首屏置顶双栏：紧接账号标题与错误提示，并排展示今日消耗与 429 限流周期消耗。
    const consumptionStripHtml = renderAccountConsumptionStrip({
      todayKey,
      todayUsage,
      cycleUsage,
      cdState,
      cooldowns,
      engine: resolvedEngine,
      acct,
      quota: q,
      colorMap,
    });
    const trendCtx = buildAccountTrendContext(data, resolvedEngine, resolvedId, days, series, rangeUsage);
    const switchingDays = usageDaysSwitchBusy(currentUsageAnalytics(data));
    const selectedDays = Number(state.usageDays);
    const chartHtml = `<section class="chart-card usage-trend-card usage-acct-chart${switchingDays ? ' is-switching-days' : ''}" data-usage-trend-scope="account" data-usage-acct-engine="${escapeHtml(resolvedEngine)}" data-usage-acct-id="${escapeHtml(resolvedId)}" aria-label="每日用量趋势"${switchingDays ? ' aria-busy="true"' : ''}>
      <div class="chart-head">
        <div class="chart-head-left"><strong>每日用量趋势</strong></div>
        <div class="chart-head-controls">
          <div class="usage-range-pills" role="group" aria-label="趋势范围">
            <button type="button" class="usage-range-pill${selectedDays === 7 ? ' is-active' : ''}" data-usage-days="7" aria-pressed="${selectedDays === 7}">近 7 天</button>
            <button type="button" class="usage-range-pill${selectedDays === 30 ? ' is-active' : ''}" data-usage-days="30" aria-pressed="${selectedDays === 30}">近 30 天</button>
          </div>
        </div>
      </div>
      <div class="usage-trend-body">
        ${renderTrendPanel(trendCtx.daily, trendCtx.totals, days, {panelId: '', selectedDate: selectedDayKey, clearAttr: 'data-usage-clear-day'})}
        ${renderTrendSvg(trendCtx.daily, {selectedDate: selectedDayKey, clipPrefix: 'usage-acct-bar-clip-', dayAttr: 'data-usage-acct-day'})}
      </div>
    </section>`;
    const modelSecHtml = renderAccountModelSectionHtml({
      days, scope, selectedDayKey, todayKey, activeUsage, colorMap,
      engine: resolvedEngine, accountId: resolvedId, site: q?.site || acct?.site || '',
    });
    return `<div class="usage-acct-detail" data-usage-acct-detail="${escapeHtml(resolvedEngine)}:${escapeHtml(resolvedId)}" style="display:flex;flex-direction:column;gap:14px;min-width:0;">
      <div class="usage-detail-head">
        <div class="usage-detail-ident usage-detail-id">
          <span class="usage-detail-ico">${safeEngineIcon(resolvedEngine)}</span>
          <div class="usage-detail-titles">
            <div style="display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap;"><strong class="usage-detail-name">${escapeHtml(name)}</strong>${tags.join('')}</div>
            <span class="usage-detail-sub mono">${escapeHtml(subText)}</span>
          </div>
        </div>
        <div class="usage-detail-actions">${actions.join('')}</div>
      </div>
      ${quotaErrorHtml}
      ${consumptionStripHtml}
      ${quotaSection}
      ${checkinSection}
      ${chartHtml}
      ${modelSecHtml}
    </div>`;
  }
  // 焦点层 1 — 异常置顶告警卡：扫描全部已登录账号，汇总整号 429 / 部分模型 429 / 耗尽 / 临期 / 待签。
  function collectUsageFocusAlerts(data, model) {
    const alerts = {rateLimited: [], partialLimited: [], exhausted: [], pending: [], expiring: []};
    const todayKey = getTodayDateKeyCn();
    for (const item of model?.loggedInAccounts || []) {
      const engine = item.engine;
      const q = item.quota;
      const acct = item.acct;
      if (!acct || acct.logged_in === false) continue;
      const accountId = workbenchAccountId(acct);
      const snap = accountQuotaSnapshot(engine, q, acct);
      const remPct = snap?.pct == null ? null : Math.max(0, Math.min(100, snap.pct));
      const cooldowns = collectAccountCooldowns(data, engine, q, acct);
      const cdState = getAccountCooldownState(acct, cooldowns);
      const name = workbenchAccountDisplayName(engine, acct);
      const row = {engine, accountId, acct, q, name, snap, remPct, cooldowns, cdState, rl: cdState.anyLimited, accountLimited: cdState.accountLimited, partialLimited: cdState.partialLimited};
      if (cdState.accountLimited) {
        const cd = cdState.primary || (acct.rate_limited ? {is_429: true, scope: 'account', bucket: 'all'} : null);
        alerts.rateLimited.push({...row, cooldown: cd, remainText: cd ? cooldownRemainingText(cd) : ''});
      } else {
        if (snap?.exhausted === true) {
          alerts.exhausted.push(row);
        }
        if (cdState.partialLimited) {
          const cd = cdState.primary;
          alerts.partialLimited.push({...row, cooldown: cd, remainText: cd ? cooldownRemainingText(cd) : ''});
        }
      }
      const ck = acct.checkin || (q?.checkin && acct.is_active ? q.checkin : null);
      if (ck && uiCheckinSupported(engine) && ck.active !== false && !ck.today_checked_in) {
        alerts.pending.push({...row, claimCredit: wbCheckinFallbackCredit(ck, engine)});
      }
      const expiryMs = nearestCreditExpiryMs({...q, ...acct, engine});
      if (expiryMs !== null && expiryMs > 0 && (expiryMs - Date.now()) < 3 * 86400000) {
        alerts.expiring.push({...row, expiryMs});
      }
    }
    return alerts;
  }
  function formatUsageAlertAccountLabel(row) {
    const engineTitle = String(cleanEngineTitle(row?.engine) || row?.engine || '').trim() || '账号';
    let acctName = String(row?.name || '').trim() || String(row?.accountId || '').trim() || '默认账号';
    if (acctName.toLowerCase().startsWith(engineTitle.toLowerCase())) {
      const stripped = acctName.slice(engineTitle.length).replace(/^[\s·:：\-]+/, '').trim();
      if (stripped) acctName = stripped;
    }
    return {engineTitle, acctName};
  }
  function formatUsageAlertAccounts(rows) {
    const unique = [];
    const seen = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row) continue;
      const key = `${row.engine || ''}:${row.accountId || ''}:${row.name || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(row);
    }
    const buildText = items => {
      const groups = new Map();
      for (const row of items) {
        const {engineTitle, acctName} = formatUsageAlertAccountLabel(row);
        if (!groups.has(engineTitle)) groups.set(engineTitle, []);
        groups.get(engineTitle).push(acctName);
      }
      return Array.from(groups, ([engineTitle, names]) => {
        const cleanNames = names.filter(n => n && n.toLowerCase() !== engineTitle.toLowerCase());
        return cleanNames.length ? `${engineTitle} ${cleanNames.join('、')}` : engineTitle;
      }).join('、');
    };
    const fullText = buildText(unique);
    return {text: fullText, fullText, total: unique.length, items: unique};
  }
  function renderUsageFocusAlert(data, model) {
    if (!data || !model) return '';
    const alerts = collectUsageFocusAlerts(data, model);
    const rlCount = alerts.rateLimited.length;
    const partialCount = alerts.partialLimited.length;
    const exhaustCount = alerts.exhausted.length;
    const hasErr = rlCount > 0 || exhaustCount > 0;
    const hasPartial = partialCount > 0;
    const pendingInfo = formatUsageAlertAccounts(alerts.pending);
    const expiringInfo = formatUsageAlertAccounts(alerts.expiring);
    const creditBits = [];
    const creditFullBits = [];
    if (pendingInfo.total) {
      const prefix = pendingInfo.total === 1 ? '待签积分' : `${pendingInfo.total} 个待签积分`;
      creditBits.push(`${prefix}：${pendingInfo.text}`);
      creditFullBits.push(`${prefix}：${pendingInfo.fullText}`);
    }
    if (expiringInfo.total) {
      const prefix = expiringInfo.total === 1 ? '积分临期' : `${expiringInfo.total} 个积分临期`;
      creditBits.push(`${prefix}：${expiringInfo.text}`);
      creditFullBits.push(`${prefix}：${expiringInfo.fullText}`);
    }
    if (!hasErr && !hasPartial) {
      // 全部健康：对待签或临期积分完整列出具体账户。
      if (!creditBits.length) return '';
      return `<div class="usage-focus-alert is-ok">
        <div class="usage-ab-main">
          <span class="usage-ab-badge is-ok">提示</span>
          <span class="usage-ab-title" title="${escapeHtml(creditFullBits.join(' · '))}">${escapeHtml(creditBits.join(' · '))}</span>
        </div>
      </div>`;
    }
    // 分行聚合：按异常类型拆成独立行并合并同渠道账号，避免长段粗体与重复流水账。
    const alertRows = [];
    const sepHtml = '<span class="usage-ab-sep"> · </span>';
    const joinFullName = (title, acctName) => acctName.toLowerCase() === title.toLowerCase() ? title : `${title} ${acctName}`;
    const groupAlertRows = rows => {
      const groups = new Map();
      for (const row of rows) {
        const title = String(cleanEngineTitle(row.engine) || row.engine || '').trim() || '账号';
        if (!groups.has(title)) groups.set(title, {title, items: []});
        groups.get(title).items.push(row);
      }
      return Array.from(groups.values());
    };
    const remainingRaw = row => String(row?.remainText || '').replace(/^剩\s*/, '').trim();
    const remainPlain = raw => {
      const value = String(raw || '').trim();
      if (!value) return '';
      return value.split(' / ').filter(Boolean).map(part => part === '即将恢复' ? part : `剩 ${part}`).join(' / ');
    };
    const remainInlineFor = raw => {
      const value = String(raw || '').trim();
      if (!value) return '';
      const parts = value.split(' / ').filter(Boolean).map(part => part === '即将恢复' ? part : `剩 ${part}`);
      return `<span class="usage-ab-nowrap">${escapeHtml(parts.join(' / '))}</span>`;
    };
    const joinRemainRaws = raws => {
      const unique = [];
      for (const raw of raws) {
        const value = String(raw || '').trim();
        if (value && !unique.includes(value)) unique.push(value);
      }
      return unique.join(' / ');
    };
    // 提取单账号全部受限模型标题与各自剩余时长（不截断、不去重合并不同模型）。
    const rowRestrictedModels = row => {
      const cdState = row?.cdState || {};
      const list = [];
      const seen = new Set();
      const pushModel = (title, remain) => {
        const cleanTitle = String(title || '').trim();
        const key = cleanTitle.toLowerCase();
        if (!cleanTitle || seen.has(key)) return;
        seen.add(key);
        list.push({title: cleanTitle, remain: String(remain || '').trim()});
      };
      for (const cd of cdState.cooldowns || []) {
        if (!cd || typeof cd !== 'object' || getCooldownScope(cd) !== 'model') continue;
        pushModel(cooldownModelDisplayName(cd) || cd.model || cd.bucket || '', cooldownRemainingText(cd).replace(/^剩\s*/, ''));
      }
      if (!list.length) {
        const fallbackRemain = remainingRaw(row);
        for (const title of cdState.modelTitles || []) pushModel(title, fallbackRemain);
      }
      if (!list.length) {
        const fallbackRemain = remainingRaw(row);
        for (const title of cdState.modelKeys || []) pushModel(title, fallbackRemain);
      }
      return list;
    };
    // 行类 A：整号 429（完整列出同渠道全部账号与各自剩余时长）。
    if (alerts.rateLimited.length) {
      const parts = [];
      const fullParts = [];
      for (const group of groupAlertRows(alerts.rateLimited)) {
        const title = group.title;
        const items = group.items.map(row => ({
          acctName: formatUsageAlertAccountLabel(row).acctName,
          remain: remainingRaw(row),
        }));
        const remainValues = items.map(it => it.remain || '');
        const sameRemain = items.length <= 1 || remainValues.every(v => v === remainValues[0]);
        const commonRemain = sameRemain ? (remainValues[0] || '') : '';
        if (sameRemain) {
          const names = items.map(it => it.acctName);
          const head = names.length === 1 ? joinFullName(title, names[0]) : `${title} ${names.join('、')}`;
          parts.push(`<span class="usage-ab-strong">${escapeHtml(head)}</span> 429${commonRemain ? `<span class="usage-ab-note">（${remainInlineFor(commonRemain)}）</span>` : ''}`);
          fullParts.push(`${head} 429${commonRemain ? `（${remainPlain(commonRemain)}）` : ''}`);
        } else {
          const accountHtml = items.map((it, idx) => {
            const label = idx === 0 ? joinFullName(title, it.acctName) : it.acctName;
            return `<span class="usage-ab-strong">${escapeHtml(label)}</span>${it.remain ? `<span class="usage-ab-note">（${remainInlineFor(it.remain)}）</span>` : ''}`;
          }).join('、');
          const accountPlain = items.map((it, idx) => {
            const label = idx === 0 ? joinFullName(title, it.acctName) : it.acctName;
            return `${label}${it.remain ? `（${remainPlain(it.remain)}）` : ''}`;
          }).join('、');
          parts.push(`${accountHtml} 429`);
          fullParts.push(`${accountPlain} 429`);
        }
      }
      alertRows.push({badgeCls: 'is-err', badgeText: '429 限流', html: parts.join(sepHtml), fullText: fullParts.join(' · ')});
    }
    // 行类 B：部分模型 429（完整列出受限模型与全部账号；按渠道 + 模型组合聚合）。
    if (alerts.partialLimited.length) {
      const parts = [];
      const fullParts = [];
      for (const group of groupAlertRows(alerts.partialLimited)) {
        const title = group.title;
        const comboGroups = new Map();
        for (const row of group.items) {
          const models = rowRestrictedModels(row);
          const comboKey = models.map(m => m.title.toLowerCase()).sort().join('\u0000') || '__partial__';
          if (!comboGroups.has(comboKey)) comboGroups.set(comboKey, {models, items: []});
          const combo = comboGroups.get(comboKey);
          if (!combo.models.length && models.length) combo.models = models;
          const acctName = formatUsageAlertAccountLabel(row).acctName;
          const remain = joinRemainRaws(models.map(m => m.remain)) || remainingRaw(row);
          combo.items.push({acctName, remain});
        }
        for (const combo of comboGroups.values()) {
          const models = combo.models;
          const modelHtml = models.length
            ? models.map(m => {
                const text = String(m.title || '');
                return text.length <= 28 ? `<span class="usage-ab-model">「${escapeHtml(text)}」</span>` : `「${escapeHtml(text)}」`;
              }).join('、')
            : '部分模型';
          const rawModelText = models.length ? models.map(m => `「${m.title}」`).join('、') : '部分模型';
          const items = combo.items;
          const remainValues = items.map(it => it.remain || '');
          const sameRemain = items.length <= 1 || remainValues.every(v => v === remainValues[0]);
          const commonRemain = sameRemain ? (remainValues[0] || '') : '';
          if (sameRemain) {
            const names = items.map(it => it.acctName);
            const head = names.length === 1 ? joinFullName(title, names[0]) : `${title} ${names.join('、')}`;
            parts.push(`<span class="usage-ab-strong">${escapeHtml(head)}</span> ${modelHtml}429<span class="usage-ab-note">（其余可用${commonRemain ? ` · ${remainInlineFor(commonRemain)}` : ''}）</span>`);
            fullParts.push(`${head} ${rawModelText}429（其余可用${commonRemain ? ` · ${remainPlain(commonRemain)}` : ''}）`);
          } else {
            const accountHtml = items.map((it, idx) => {
              const label = idx === 0 ? joinFullName(title, it.acctName) : it.acctName;
              return `<span class="usage-ab-strong">${escapeHtml(label)}</span>${it.remain ? `<span class="usage-ab-note">（${remainInlineFor(it.remain)}）</span>` : ''}`;
            }).join('、');
            const accountPlain = items.map((it, idx) => {
              const label = idx === 0 ? joinFullName(title, it.acctName) : it.acctName;
              return `${label}${it.remain ? `（${remainPlain(it.remain)}）` : ''}`;
            }).join('、');
            parts.push(`${accountHtml} ${modelHtml}429<span class="usage-ab-note">（其余可用）</span>`);
            fullParts.push(`${accountPlain} ${rawModelText}429（其余可用）`);
          }
        }
      }
      alertRows.push({badgeCls: 'is-partial', badgeText: '部分模型 429', html: parts.join(sepHtml), fullText: fullParts.join(' · ')});
    }
    // 行类 C：额度/积分已用完，按渠道与额度类型聚合，完整列出全部账号。
    if (alerts.exhausted.length) {
      const allWbCreditsExhausted = alerts.exhausted.every(row => isWorkbuddyNativeCredits(row.engine, row.acct, row.snap));
      const parts = [];
      const fullParts = [];
      // WorkBuddy 原生积分：按渠道合并并完整列出全部账号。
      const nativeGroups = groupAlertRows(alerts.exhausted.filter(row => isWorkbuddyNativeCredits(row.engine, row.acct, row.snap)));
      for (const group of nativeGroups) {
        const title = group.title;
        const acctNames = [];
        const seenNames = new Set();
        for (const row of group.items) {
          const {acctName} = formatUsageAlertAccountLabel(row);
          const key = acctName.toLowerCase();
          if (seenNames.has(key)) continue;
          seenNames.add(key);
          acctNames.push(acctName);
        }
        const head = acctNames.length === 1 ? joinFullName(title, acctNames[0]) : `${title} ${acctNames.join('、')}`;
        const freeNote = group.items.some(row => !row.partialLimited) ? '<span class="usage-ab-note">（限免可用）</span>' : '';
        parts.push(`<span class="usage-ab-strong">${escapeHtml(head)}</span><span class="usage-ab-nowrap">积分已用完</span>${freeNote}`);
        fullParts.push(`${head} 积分已用完`);
      }
      // 其他渠道：按 (title, label) 合并同额度类型账号，保留原去重复前缀逻辑。
      const otherGroups = new Map();
      for (const row of alerts.exhausted) {
        if (isWorkbuddyNativeCredits(row.engine, row.acct, row.snap)) continue;
        const {engineTitle, acctName} = formatUsageAlertAccountLabel(row);
        const title = engineTitle;
        const rawName = String(row.name || '').trim();
        let label = String(row.snap?.label || '额度').trim() || '额度';
        if (rawName && label.toLowerCase().startsWith(rawName.toLowerCase())) {
          label = label.slice(rawName.length).replace(/^[\s·:：\-]+/, '').trim() || '额度';
        }
        const key = `${title}\u0000${label}`;
        if (!otherGroups.has(key)) otherGroups.set(key, {title, label, names: [], seen: new Set()});
        const group = otherGroups.get(key);
        if (!group.seen.has(acctName.toLowerCase())) {
          group.seen.add(acctName.toLowerCase());
          group.names.push(acctName);
        }
      }
      for (const group of otherGroups.values()) {
        const {title, label, names} = group;
        const head = names.length === 1 ? joinFullName(title, names[0]) : `${title} ${names.join('、')}`;
        parts.push(`<span class="usage-ab-strong">${escapeHtml(head)}</span> ${escapeHtml(label)} <span class="usage-ab-nowrap">已用完</span>`);
        fullParts.push(`${head} ${label} 已用完`);
      }
      alertRows.push({
        badgeCls: 'is-err',
        badgeText: allWbCreditsExhausted ? '积分已用完' : '已用完',
        html: parts.join(sepHtml),
        fullText: fullParts.join(' · '),
      });
    }
    // 行类 D：待签/临期积分作为独立副行，保留 .usage-ab-sub 结构兼容单测。
    const subRowHtml = creditBits.length
      ? `<div class="usage-ab-row is-sub"><span class="usage-ab-badge is-ok">提示</span><span class="usage-ab-sub" title="${escapeHtml(creditFullBits.join(' · '))}">${escapeHtml(creditBits.join(' · '))}</span></div>`
      : '';
    const rowsHtml = alertRows.map(row => `<div class="usage-ab-row" title="${escapeHtml(row.fullText)}"><span class="usage-ab-badge ${row.badgeCls}">${escapeHtml(row.badgeText)}</span><div class="usage-ab-title">${row.html}</div></div>`).join('') + subRowHtml;
    const totalRowCount = alertRows.length + (creditBits.length ? 1 : 0);
    const alertCls = hasErr ? 'is-err' : 'is-partial';
    return `<div class="usage-focus-alert ${alertCls}${totalRowCount > 1 ? ' is-multiline' : ''}" role="status">
      <div class="usage-ab-rows">${rowsHtml}</div>
    </div>`;
  }
  // 焦点层 2 — 大字家底 Hero 卡组：每个独立积分池各一张 / 主力余量 / 今日消耗。
  function renderUsageHeroGrid(data, model) {
    const an = data ? currentUsageAnalytics(data) : {};
    const totals = an?.totals || {};
    const daily = Array.isArray(an?.daily) ? an.daily : [];
    const todayKey = getTodayDateKeyCn();
    const todayDay = findUsageTodayDay(data, todayKey) || {};
    const days = usageAnalyticsWindowDays(an, state.usageDays);
    const todayTokens = resolveUsageTodayTokens(data, todayKey);
    const todayTurns = positive(todayDay.turns);
    const todayCost = positive(todayDay.cost_usd);
    const periodCost = positive(totals.cost_usd);
    const periodTokens = positive(totals.total_tokens ?? totals.tokens);
    const loggedInCount = model?.loggedInAccounts?.length || 0;
    const totalCount = loggedInCount + (model?.loggedOutAccounts?.length || 0);
    const creditPools = collectIndependentCreditPools(data, model);
    const heroCards = [];
    // 独立积分池卡：按池顺序逐个渲染，每个池只展示本池积分与真实倍率折算。
    if (creditPools.length > 0) {
      for (const pool of creditPools) {
        const availCount = Math.max(0, pool.accountCount - pool.blocked);
        const remPct = pool.cap > 0 ? Math.max(0, Math.min(100, pool.credits * 100 / pool.cap)) : null;
        const tone = remPct == null ? 'is-ok' : quotaRemainingTone(remPct, {longCycle: true, lowRemainingWarning: false});
        const trackW = remPct == null ? 0 : Math.max(0, Math.min(100, remPct));
        const claimBtn = pool.pending > 0
          ? `<button type="button" class="soft-btn is-sm is-accent usage-hero-claim" data-wb-claim-acct="${escapeHtml(pool.mainAcct?.account_id || pool.mainEntry?.quota?.active_account_id || '')}" data-wb-engine="${escapeHtml(pool.mainEngine || pool.engine)}">领 +${pool.pending}</button>`
          : '';
        let footTxt = '';
        if (pool.partial > 0 && pool.blocked === 0) {
          footTxt = `可用 ${availCount} / 共 ${pool.accountCount} 号 · ${pool.partial} 号部分模型 429（其余可用）`;
        } else if (pool.partial > 0 && pool.blocked > 0) {
          footTxt = `可用 ${availCount} / 共 ${pool.accountCount} 号 · ${pool.blocked} 不可用 · ${pool.partial} 部分模型 429`;
        } else if (pool.blocked > 0) {
          footTxt = `可用 ${availCount} / 共 ${pool.accountCount} 号 · ${pool.blocked} 不可用`;
        } else {
          footTxt = `可用 ${availCount} / 共 ${pool.accountCount} 号`;
        }
        if (!pool.mainAcct) footTxt = `${pool.accountCount} 个积分号`;
        const footTitle = pool.partial > 0 && pool.partialModels.length ? `${footTxt} · 受限模型：${pool.partialModels.join('、')}` : footTxt;
        const rateHtml = pool.rateInfo
          ? `<div class="usage-hc-rate mono" title="${escapeHtml(pool.rateInfo.title)}"><span class="usage-hc-rate-core">约可调 ${escapeHtml(pool.rateInfo.callsShort)} · ${escapeHtml(pool.rateInfo.rateTag)}</span><span class="usage-hc-rate-model">· ${escapeHtml(pool.rateInfo.compactModel)}</span></div>`
          : '';
        heroCards.push(`<div class="usage-hero-card" data-credit-pool="${escapeHtml(pool.key)}">
        <div class="usage-hc-head"><span class="usage-hc-label" title="${escapeHtml(pool.title)}">${escapeHtml(pool.label)}</span>${claimBtn}</div>
        <div class="usage-hc-main">
          <div class="usage-hc-big ${tone} mono">${escapeHtml(fmtFocusCredit(pool.credits))}</div>
          <div class="usage-hc-cap mono">${pool.cap > 0 ? `/ ${escapeHtml(fmtFocusCredit(pool.cap))}` : '官方实时同步'}</div>
        </div>
        <div class="usage-hc-track"><i class="usage-hc-fill ${tone}" style="width:${trackW}%"></i></div>
        ${rateHtml}
        <div class="usage-hc-foot${pool.partial > 0 ? ' is-partial' : ''}" title="${escapeHtml(footTitle)}">${escapeHtml(footTxt)}</div>
      </div>`);
      }
    } else {
      // 无任何积分池时沿用第二引擎余量兜底卡。
      const nonWb = (model?.loggedInAccounts || []).filter(item => !uiWorkbuddyFamily(item.engine));
      const pick = nonWb.find(item => item.acct.is_active) || nonWb[0];
      if (pick) {
        const snap = accountQuotaSnapshot(pick.engine, pick.quota, pick.acct);
        const remPct = snap?.pct == null ? null : Math.max(0, Math.min(100, snap.pct));
        const tone = remPct == null ? '' : quotaRemainingTone(remPct);
        const trackW = remPct == null ? 0 : Math.max(0, Math.min(100, remPct));
        const pctTxt = remPct == null ? '—' : fmtFocusPct(remPct);
        const pickTitle = `${cleanEngineTitle(pick.engine)} · ${pick.acct?.account_label || '主力账号'}`;
        heroCards.push(`<div class="usage-hero-card">
          <div class="usage-hc-head"><span class="usage-hc-label" title="${escapeHtml(pickTitle)}">${escapeHtml(pickTitle)}</span></div>
          <div class="usage-hc-big ${tone} mono">${escapeHtml(pctTxt)}${remPct != null ? '<span class="usage-hc-unit">%</span>' : ''}</div>
          <div class="usage-hc-cap mono">${escapeHtml(snap?.text || '余量')}</div>
          <div class="usage-hc-track"><i class="usage-hc-fill ${tone}" style="width:${trackW}%"></i></div>
          <div class="usage-hc-foot">${escapeHtml(snap?.label || '实时额度')}</div>
        </div>`);
      } else {
        heroCards.push(`<div class="usage-hero-card"><div class="usage-hc-head"><span class="usage-hc-label" title="暂无积分账号">暂无积分账号</span></div><div class="usage-hc-big mono">—</div><div class="usage-hc-foot">登录 WorkBuddy 后显示</div></div>`);
      }
    }
    // 主力订阅余量卡：过滤所有已归入积分池的账号与 WorkBuddy 家族，防止积分号被误当订阅百分比卡。
    let card2 = '';
    const creditPoolAccountKeys = new Set();
    for (const pool of creditPools) for (const acct of pool.accounts) creditPoolAccountKeys.add(`${acct.engine}|${acct.accountId}`);
    const subAccounts = (model?.loggedInAccounts || []).filter(item => {
      if (uiWorkbuddyFamily(item.engine)) return false;
      if (creditPoolAccountKeys.has(`${String(item.engine || '').trim()}|${workbenchAccountId(item.acct)}`)) return false;
      const snap = accountQuotaSnapshot(item.engine, item.quota, item.acct);
      return snap?.hasQuota;
    });
    const mainSub = subAccounts.find(item => item.acct.is_active) || subAccounts[0];
    if (mainSub) {
      const wins = normalizeQuotaWindows(mainSub.engine, Array.isArray(mainSub.acct.windows) ? mainSub.acct.windows : (Array.isArray(mainSub.quota?.windows) ? mainSub.quota.windows : []));
      const topWins = wins.slice(0, 2);
      const cols = topWins.map(win => {
        const usedPct = win?.used_pct != null && Number.isFinite(Number(win.used_pct)) ? Number(win.used_pct) : null;
        let rem = usedPct !== null ? Math.max(0, 100 - Math.min(100, Math.max(0, usedPct))) : null;
        if (rem === null && win?.remaining_pct != null && Number.isFinite(Number(win.remaining_pct))) rem = quotaClampPct(win.remaining_pct);
        const tone = rem === null ? '' : quotaRemainingTone(rem, {longCycle: isLongCycleQuotaWindow(win, false)});
        const pctTxt = rem == null ? '—' : fmtFocusPct(rem);
        const trackW = rem == null ? 0 : Math.max(0, Math.min(100, rem));
        const fullLabel = compactQuotaWindowLabel(win?.label || win?.window || '额度');
        const labelParts = fullLabel.split(/\s*[·•]\s*/).filter(Boolean);
        const periodLabel = labelParts.length > 1 ? labelParts[labelParts.length - 1] : fullLabel;
        const label = periodLabel;
        const resetText = formatQuotaResetShortSummary(win, false);
        const resetTitle = formatQuotaResetFullTitle(win);
        return `<div class="usage-dq-col">
          <span class="usage-dq-label" title="${escapeHtml(fullLabel)}">${escapeHtml(label)}</span>
          <span class="usage-dq-pct mono ${tone}">${escapeHtml(pctTxt)}${rem != null ? '%' : ''}</span>
          <span class="usage-dq-track"><i class="usage-dq-fill ${tone}" style="width:${trackW}%"></i></span>
          <span class="usage-dq-reset" title="${escapeHtml(resetTitle)}">${escapeHtml(resetText)}</span>
        </div>`;
      }).join('');
      const subEngine = cleanEngineTitle(mainSub.engine);
      const subFull = `${subEngine} · 订阅余量`;
      card2 = `<div class="usage-hero-card">
        <div class="usage-hc-head"><span class="usage-hc-label" title="${escapeHtml(subFull)}">${escapeHtml(`${subEngine} · 余量`)}</span></div>
        <div class="usage-dual-quota">${cols || '<span class="usage-hc-foot">暂无窗口数据</span>'}</div>
      </div>`;
    } else {
      card2 = `<div class="usage-hero-card"><div class="usage-hc-head"><span class="usage-hc-label" title="订阅余量">订阅余量</span></div><div class="usage-hc-foot">暂无订阅制账号</div></div>`;
    }
    heroCards.push(card2);
    // 今日总消耗卡。
    const activeCount = (model?.loggedInAccounts || []).filter(item => {
      const today = getAccountDayUsage(data, item.engine, workbenchAccountId(item.acct), todayKey);
      return today.total_tokens > 0;
    }).length;
    const todayFootLine = `估算 ${fmtUsd(todayCost)}${todayTurns ? ` · ${todayTurns} 轮` : ''}`;
    const periodFootLine = `近 ${days} 天累计 ${fmtTokens(periodTokens)}`;
    const card3 = `<div class="usage-hero-card">
      <div class="usage-hc-head"><span class="usage-hc-label" title="今日总消耗">今日总消耗</span><span class="usage-hc-active mono">${activeCount}/${loggedInCount} 活跃</span></div>
      <div class="usage-hc-big mono">${data ? fmtTokens(todayTokens) : '—'}<span class="usage-hc-unit">Tok</span></div>
      <div class="usage-hc-foot is-stacked">
        <span class="usage-hc-foot-line" title="${escapeHtml(todayFootLine)}">${escapeHtml(todayFootLine)}</span>
        <span class="usage-hc-foot-line" title="${escapeHtml(periodFootLine)}">${escapeHtml(periodFootLine)}</span>
      </div>
    </div>`;
    heroCards.push(card3);
    const totalHeroCards = heroCards.length;
    const gridCls = totalHeroCards === 4 ? ' is-cols-2' : (totalHeroCards >= 5 ? ' is-cols-many' : '');
    return `<div class="usage-hero-grid${gridCls}">${heroCards.join('')}</div>`;
  }
  function renderUsageOverviewDetail(data, model) {
    const built = model || buildUsageWorkbenchModel(data);
    const an = currentUsageAnalytics(data);
    const tot = an?.totals || {};
    const days = usageAnalyticsWindowDays(an, state.usageDays);
    const totalTokens = positive(tot.total_tokens ?? tot.tokens);
    const turns = positive(tot.turns);
    const cost = positive(tot.cost_usd);
    const focusAlert = renderUsageFocusAlert(data, built);
    const heroGrid = renderUsageHeroGrid(data, built);
    return `<div class="usage-detail-head" data-usage-detail-overview>
      <div class="usage-detail-ident usage-detail-id">
        <span class="usage-detail-ico" aria-hidden="true">▦</span>
        <div class="usage-detail-titles">
          <strong class="usage-detail-name">焦点总览与趋势</strong>
          <span class="usage-detail-sub mono">近 ${days} 天 · ${fmtTokens(totalTokens)} Tokens · ${turns} 轮 · 约 ${fmtUsd(cost)}</span>
        </div>
      </div>
      <div class="usage-detail-actions">
        <div class="usage-range-pills" role="group" aria-label="统计范围">
          <button type="button" class="usage-range-pill${state.usageDays === 7 ? ' is-active' : ''}" data-usage-days="7" aria-pressed="${state.usageDays === 7}">近 7 天</button>
          <button type="button" class="usage-range-pill${state.usageDays === 30 ? ' is-active' : ''}" data-usage-days="30" aria-pressed="${state.usageDays === 30}">近 30 天</button>
        </div>
      </div>
    </div>
    ${focusAlert}
    ${heroGrid}
    <div class="usage-lower-panel" data-usage-lower-panel>
      <div class="usage-lower-hint">点击左侧任意账号可看该账号专属趋势图</div>
      <div id="usageAnalyticsPane">${renderUsageAnalyticsPane(data)}</div>
    </div>
    ${renderProviderBudgets(data.custom_providers || state.customProviders || [], '', null)}
    ${renderGatewayUsageCards(data?.gateways)}`;
  }
  function renderUsageProviderDetail(data, providerId, model) {
    const providers = model?.providers || getWorkbenchProviders(data);
    const p = providers.find(item => String(item.id) === String(providerId));
    if (!p) {
      return `<div class="usage-provider-detail"><div class="usage-model-empty"><span>该渠道不存在或尚未配置 Key</span></div></div>`;
    }
    const mounted = collectMountedEnginesByProvider(data?.quotas || [], providers).byProvider.get(p.id) || [];
    const pid = escapeHtml(p.id);
    const live = usageProviderSnapshot(p.id) || (p.remote_quota && typeof p.remote_quota === 'object' && Object.hasOwn(p.remote_quota, 'ok') ? p.remote_quota : null);
    const checking = Boolean(state.providerQuotaChecking?.[p.id]);
    const editing = state.budgetEditingId === p.id;
    const editingProvider = editing ? p : null;
    const panel = editingProvider ? `<form class="budget-panel" data-budget-save="${pid}">
      <div class="budget-panel-head"><strong>设置限额 · ${escapeHtml(editingProvider.name)}</strong><button type="button" class="soft-btn is-sm" data-budget-close aria-label="关闭限额编辑">×</button></div>
      ${renderBudgetInputs(editingProvider.budget || editingProvider)}
      <div class="budget-actions"><button type="submit" class="soft-btn budget-primary">保存限额</button><button type="button" class="soft-btn" data-budget-close>取消</button><span role="status" class="quota-note"></span></div></form>` : '';
    const eff = providerEffectiveRemoteQuota(p);
    const mountedNames = mounted.flatMap(item => (item.accounts?.length ? item.accounts : [{name: ''}])).map(account => account.name).filter(Boolean);
    const mountedLinks = mounted.flatMap(item => (item.accounts?.length ? item.accounts : [{accountId: '', name: ''}])).map(account =>
      `<button type="button" class="soft-btn is-sm" data-usage-select="account:${escapeHtml(item.engine)}:${escapeHtml(account.accountId)}">${escapeHtml(`${item.name}${account.name ? ` · ${account.name}` : ''}`)}</button>`).join('');
    const subParts = [p.base_url ? String(p.base_url) : '', p.default_model ? `默认 ${formatFriendlyModelName(p.default_model)}` : '', mountedNames.length ? `已绑定至 ${mountedNames.join('、')}` : '未绑定'].filter(Boolean);
    return `<div class="usage-provider-detail" data-provider-detail="${pid}" style="display:flex;flex-direction:column;gap:14px;min-width:0;">
      <div class="usage-detail-head">
        <div class="usage-detail-ident usage-detail-id">
          <span class="usage-detail-ico">${safeEngineIcon(p.id)}</span>
          <div class="usage-detail-titles">
            <strong class="usage-detail-name">${escapeHtml(p.name || p.id)}</strong>
            <span class="usage-detail-sub mono">${escapeHtml(subParts.join(' · '))}</span>
          </div>
        </div>
        <div class="usage-detail-actions">
          <button type="button" class="soft-btn is-sm" data-budget-toggle="${pid}" aria-expanded="${editing}">${editing ? '收起预算' : '调整预算'}</button>
          ${live || eff.enabled ? `<button type="button" class="soft-btn is-sm" data-check-provider-quota="${pid}" ${checking ? 'disabled aria-busy="true"' : ''}>${checking ? '查询中…' : '↻ 查余额'}</button>` : `<button type="button" class="soft-btn is-sm" data-edit-custom-quota="${pid}">配置余额查询</button>`}
          ${mountedLinks}
        </div>
      </div>
      ${renderProviderBudgetCard(p, mounted, {showQuotaAction: false})}
      ${panel}
    </div>`;
  }
  function renderUsageGatewayDetail(data) {
    const usageCards = renderGatewayUsageCards(data?.gateways);
    return `<div class="usage-gateway-detail" style="display:flex;flex-direction:column;gap:14px;min-width:0;">
      <div class="usage-detail-head">
        <div class="usage-detail-ident usage-detail-id">
          <span class="usage-detail-ico" aria-hidden="true">⇄</span>
          <div class="usage-detail-titles">
            <strong class="usage-detail-name">本机网关与中转</strong>
            <span class="usage-detail-sub mono">发现本机 Magpie / Sub2API 网关，一键导入渠道并挂载到 CLI</span>
          </div>
        </div>
        <div class="usage-detail-actions"><button type="button" class="soft-btn is-sm" data-gw-action="settings">网关与渠道配置</button></div>
      </div>
      ${usageCards}
      <section id="gatewayDiscoverCard" class="quota-card gw-card">${renderGatewayDiscover()}</section>
    </div>`;
  }
  function renderUsageDetailHtml(data = state.usageCache, selection = null, model = null) {
    if (!data) return renderUsageSkeleton();
    const built = model || buildUsageWorkbenchModel(data);
    const sel = selection || resolveUsageSelection(data, built);
    if (sel.kind === 'provider' || sel.kind === 'gateway') {
      state.usageSelection = {kind: 'overview'};
      return renderUsageOverviewDetail(data, built);
    }
    if (sel.kind === 'account') return renderUsageAccountDetail(data, sel.engine, sel.accountId, built);
    if (sel.kind === 'provider') return renderUsageProviderDetail(data, sel.id, built);
    if (sel.kind === 'gateway') return renderUsageGatewayDetail(data);
    return renderUsageOverviewDetail(data, built);
  }
  function renderUsageMobileDrawerHtml(detailHtml, selection, model) {
    const open = Boolean(state.usageMobileDetailOpen);
    const title = usageSelectionTitle(selection, model);
    return `<div class="usage-mobile-drawer${open ? ' is-open' : ''}" data-usage-mobile-drawer aria-hidden="${open ? 'false' : 'true'}">
      <div class="usage-mobile-scrim" data-usage-mobile-close></div>
      <div class="usage-mobile-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
        <div class="usage-sheet-grip usage-sheet-handle" aria-hidden="true"></div>
        <div class="usage-mobile-head">
          <button type="button" class="usage-mobile-close" data-usage-mobile-close aria-label="返回目录">‹</button>
          <strong class="usage-mobile-title">${escapeHtml(title)}</strong>
          <button type="button" class="usage-mobile-close" data-usage-mobile-close aria-label="关闭">×</button>
        </div>
        <div class="usage-mobile-body usage-mobile-sheet-body" data-usage-mobile-body>${detailHtml}</div>
      </div>
    </div>`;
  }
  function renderUsageWorkbenchHtml() {
    const data = state.usageCache;
    const model = buildUsageWorkbenchModel(data);
    const selection = resolveUsageSelection(data, model);
    const mobile = isUsageMobileLayout();
    const detailHtml = renderUsageDetailHtml(data, selection, model);
    return `${renderUsageGlobalBar(data, model)}<div class="usage-split-shell" data-usage-split>
      <aside class="usage-master-pane" data-usage-master>${renderUsageMasterPaneHtml(data, model, selection)}</aside>
      <main class="usage-detail-pane" data-usage-detail>${mobile ? '' : detailHtml}</main>
    </div>${renderUsageMobileDrawerHtml(mobile ? detailHtml : '', selection, model)}`;
  }
  function usageSheetPanelEl() {
    if (typeof document === 'undefined') return null;
    try {
      return (typeof $ === 'function' ? $('sheetPanel') : null) || document.querySelector?.('.sheet-panel') || null;
    } catch (_) { return null; }
  }
  let usageWorkbenchObserverReady = false;
  function syncUsageWorkbenchShellState() {
    const panel = usageSheetPanelEl();
    if (!panel || !panel.classList?.contains?.('is-usage-split')) return;
    const doc = typeof document !== 'undefined' ? document : null;
    const body = doc?.getElementById?.('sheetBody') || (typeof $ === 'function' ? $('sheetBody') : null);
    const overlay = doc?.getElementById?.('sheetOverlay') || (typeof $ === 'function' ? $('sheetOverlay') : null);
    const hasWorkbench = Boolean(body?.querySelector?.('[data-usage-workbench]'))
      || String(body?.innerHTML || '').includes('data-usage-workbench');
    if (!body || overlay?.hidden === true || !hasWorkbench) resetUsageWorkbenchShell();
  }
  function installUsageWorkbenchShellGuard() {
    if (!usageWorkbenchObserverReady && typeof document !== 'undefined') {
      usageWorkbenchObserverReady = true;
      try {
        const ObserverCtor = (typeof window !== 'undefined' && window.MutationObserver)
          || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
        const panel = usageSheetPanelEl();
        if (ObserverCtor && typeof ObserverCtor === 'function' && panel) {
          const observer = new ObserverCtor(() => syncUsageWorkbenchShellState());
          observer.observe(panel, {attributes: true, attributeFilter: ['class']});
          const body = document.getElementById?.('sheetBody') || (typeof $ === 'function' ? $('sheetBody') : null);
          const overlay = document.getElementById?.('sheetOverlay') || (typeof $ === 'function' ? $('sheetOverlay') : null);
          if (body) observer.observe(body, {childList: true});
          if (overlay) observer.observe(overlay, {attributes: true, attributeFilter: ['hidden', 'class']});
        }
      } catch (_) {}
    }
    // 包裹统一弹窗开关：任何切换/关闭弹窗路径都会先清理工作台专属壳状态，避免污染普通弹窗。
    try {
      if (typeof openSheet === 'function' && !openSheet.__tailaiUsageSplitGuard) {
        const original = openSheet;
        const wrapped = function (...args) {
          resetUsageWorkbenchShell();
          return original.apply(this, args);
        };
        wrapped.__tailaiUsageSplitGuard = true;
        openSheet = wrapped;
      }
    } catch (_) {}
    try {
      if (typeof closeSheet === 'function' && !closeSheet.__tailaiUsageSplitGuard) {
        const original = closeSheet;
        const wrapped = function (...args) {
          resetUsageWorkbenchShell();
          return original.apply(this, args);
        };
        wrapped.__tailaiUsageSplitGuard = true;
        closeSheet = wrapped;
      }
    } catch (_) {}
    try {
      if (typeof requestCloseSheet === 'function' && !requestCloseSheet.__tailaiUsageSplitGuard) {
        const original = requestCloseSheet;
        const wrapped = function (...args) {
          const result = original.apply(this, args);
          if (result !== false) resetUsageWorkbenchShell();
          return result;
        };
        wrapped.__tailaiUsageSplitGuard = true;
        requestCloseSheet = wrapped;
      }
    } catch (_) {}
  }
  function applyUsageSplitPanelClass() {
    usageSheetPanelEl()?.classList?.add?.('is-usage-split');
    installUsageWorkbenchShellGuard();
    installUsageResponsiveGuards();
  }
  function resetUsageWorkbenchShell(opts = {}) {
    usageSheetPanelEl()?.classList?.remove?.('is-usage-split');
    state.usageMobileDetailOpen = false;
    try {
      const drawer = typeof document !== 'undefined' ? document.querySelector?.('[data-usage-mobile-drawer]') : null;
      drawer?.classList?.remove?.('is-open');
      drawer?.setAttribute?.('aria-hidden', 'true');
    } catch (_) {}
    if (opts?.resetSelection) {
      state.usageSelection = {kind: 'overview'};
      state.usageAcctDay = '';
      state.usageAcctScope = 'range';
    }
  }
  // 单账号详情切换天数时只局部更新副文案、趋势图与模型明细，保留外层容器与配额卡节点。
  function patchUsageAccountDetailDom(container, data, selection, model, an, days) {
    const found = findWorkbenchAccount(data, selection.engine, selection.accountId, model);
    if (!found) return false;
    const {entry, acct} = found;
    const q = entry.quota;
    const resolvedEngine = entry.engine;
    const resolvedId = workbenchAccountId(acct);
    const detailRoot = container?.querySelector?.('.usage-acct-detail');
    if (!detailRoot || String(detailRoot.getAttribute?.('data-usage-acct-detail') || '') !== `${resolvedEngine}:${resolvedId}`) return false;
    const chartCard = detailRoot.querySelector?.('.usage-acct-chart');
    const trendBody = chartCard?.querySelector?.('.usage-trend-body') || detailRoot.querySelector?.('.usage-trend-body');
    const modelSec = detailRoot.querySelector?.('.usage-model-sec');
    if (!trendBody || !modelSec) return false;
    const todayKey = getTodayDateKeyCn();
    const series = getAccountDailySeries(data, resolvedEngine, resolvedId, days);
    const rangeUsage = getAccountRangeUsage(data, resolvedEngine, resolvedId, days);
    const colorMap = buildModelColorMap(rangeUsage.models);
    const wantedDayKey = normalizeUsageDayKey(state.usageAcctDay, todayKey);
    const isDayScope = state.usageAcctScope === 'day' && Boolean(wantedDayKey) && series.some(day => day.dateKey === wantedDayKey);
    const scope = isDayScope ? 'day' : 'range';
    const selectedDayKey = isDayScope ? wantedDayKey : '';
    const dayUsage = isDayScope
      ? (series.find(day => day.dateKey === selectedDayKey) || getAccountDayUsage(data, resolvedEngine, resolvedId, selectedDayKey))
      : null;
    const activeUsage = scope === 'range' ? rangeUsage : dayUsage;
    const sub = detailRoot.querySelector?.('.usage-detail-sub');
    if (sub) {
      sub.textContent = usageAccountDetailSubText(
        entry, acct, q, resolvedEngine,
        workbenchAccountDisplayName(resolvedEngine, acct), acct.logged_in === true,
      );
    }
    const trendCtx = buildAccountTrendContext(data, resolvedEngine, resolvedId, days, series, rangeUsage);
    trendBody.innerHTML = `${renderTrendPanel(trendCtx.daily, trendCtx.totals, days, {panelId: '', selectedDate: selectedDayKey, clearAttr: 'data-usage-clear-day'})}${renderTrendSvg(trendCtx.daily, {selectedDate: selectedDayKey, clipPrefix: 'usage-acct-bar-clip-', dayAttr: 'data-usage-acct-day'})}`;
    if (chartCard) {
      const switchingDays = usageDaysSwitchBusy(an);
      chartCard.classList?.toggle?.('is-switching-days', switchingDays);
      if (switchingDays) chartCard.setAttribute?.('aria-busy', 'true');
      else chartCard.removeAttribute?.('aria-busy');
    }
    const nextModelHtml = renderAccountModelSectionHtml({
      days, scope, selectedDayKey, todayKey, activeUsage, colorMap,
      engine: resolvedEngine, accountId: resolvedId, site: q?.site || acct?.site || '',
    });
    if ('outerHTML' in modelSec) modelSec.outerHTML = nextModelHtml;
    return true;
  }
  function updateUsageDetailDom({resetScroll = false} = {}) {
    const body = usageBody();
    const root = body?.querySelector?.('[data-usage-workbench]');
    if (!root) return false;
    const sliderHostsBefore = captureUsageSliderHosts(root);
    const data = state.usageCache;
    const model = buildUsageWorkbenchModel(data);
    const selection = resolveUsageSelection(data, model);
    const mobile = isUsageMobileLayout();
    const detail = root.querySelector?.('[data-usage-detail]');
    const mobileBody = root.querySelector?.('.usage-mobile-sheet-body');
    const an = currentUsageAnalytics(data);
    const days = usageAnalyticsWindowDays(an, state.usageDays);
    // 概览态切换天数时只局部替换趋势、排行、总消耗卡与标题副文案，跳过未变化的渠道/网关/出口卡片。
    const activeContainer = mobile ? mobileBody : detail;
    const canPatchOverview = selection.kind === 'overview' && Boolean(activeContainer)
      && Boolean(activeContainer.querySelector?.('[data-usage-detail-overview]'))
      && Boolean(activeContainer.querySelector?.('.usage-hero-grid'))
      && Boolean(activeContainer.querySelector?.('.usage-trend-body'))
      && Boolean(activeContainer.querySelector?.('.usage-ranking-body'));
    const accountDetailKey = selection.kind === 'account' ? `${selection.engine}:${selection.accountId}` : '';
    const mountedAccountDetail = selection.kind === 'account' ? activeContainer?.querySelector?.('.usage-acct-detail') : null;
    const canPatchAccount = selection.kind === 'account' && Boolean(activeContainer) && Boolean(mountedAccountDetail)
      && String(mountedAccountDetail.getAttribute?.('data-usage-acct-detail') || '') === accountDetailKey
      && Boolean(activeContainer.querySelector?.('.usage-trend-body'))
      && Boolean(activeContainer.querySelector?.('.usage-model-sec'));
    if (canPatchOverview) {
      const tot = an?.totals || {};
      const daily = Array.isArray(an?.daily) ? an.daily : [];
      const totalTokens = positive(tot.total_tokens ?? tot.tokens);
      const turns = positive(tot.turns);
      const cost = positive(tot.cost_usd);
      const sub = activeContainer.querySelector('.usage-detail-sub');
      if (sub) sub.textContent = `近 ${days} 天 · ${fmtTokens(totalTokens)} Tokens · ${turns} 轮 · 约 ${fmtUsd(cost)}`;
      const hero = activeContainer.querySelector('.usage-hero-grid');
      if (hero) hero.outerHTML = renderUsageHeroGrid(data, model);
      const trendBody = activeContainer.querySelector('.usage-trend-body');
      if (trendBody) trendBody.innerHTML = `${renderTrendPanel(daily, tot, days)}${renderTrendSvg(daily)}`;
      const scopeDetails = activeContainer.querySelector('#usageScopeDetails');
      if (scopeDetails) {
        const detailsState = captureUsageDetailsState(scopeDetails);
        if (updateUsageRankingDom(scopeDetails, an, data?.by_model, an)) {
          restoreUsageDetailsState(scopeDetails, detailsState);
        } else {
          scopeDetails.innerHTML = renderUsageRankingCard(an, data?.by_model, an);
        }
      }
      syncUsageDaysControlsDom(state.usageDays, usageDaysSwitchBusy(an));
    } else if (canPatchAccount && patchUsageAccountDetailDom(activeContainer, data, selection, model, an, days)) {
      syncUsageDaysControlsDom(state.usageDays, usageDaysSwitchBusy(an));
    } else {
      const detailHtml = renderUsageDetailHtml(data, selection, model);
      if (mobile) {
        if (detail) detail.innerHTML = '';
        if (mobileBody) {
          const prev = mobileBody.scrollTop;
          const detailsState = captureUsageDetailsState(mobileBody);
          mobileBody.innerHTML = detailHtml;
          restoreUsageDetailsState(mobileBody, detailsState);
          mobileBody.scrollTop = resetScroll ? 0 : prev;
        }
      } else {
        if (mobileBody) mobileBody.innerHTML = '';
        if (detail) {
          const prev = detail.scrollTop;
          const detailsState = captureUsageDetailsState(detail);
          detail.innerHTML = detailHtml;
          restoreUsageDetailsState(detail, detailsState);
          detail.scrollTop = resetScroll ? 0 : prev;
        }
      }
    }
    const drawer = root.querySelector?.('[data-usage-mobile-drawer]');
    if (drawer) {
      const open = Boolean(state.usageMobileDetailOpen);
      drawer.classList?.toggle?.('is-open', open);
      drawer.setAttribute?.('aria-hidden', open ? 'false' : 'true');
      const title = drawer.querySelector?.('.usage-mobile-title');
      if (title) title.textContent = usageSelectionTitle(selection, model);
    }
    // 左栏概览副标题与右侧统计同源同步，只改文案不重建目录节点也不触碰滚动位置。
    const master = root.querySelector?.('[data-usage-master]');
    const overviewSubEl = master?.querySelector?.('[data-usage-select="overview"] .usage-ov-sub');
    if (overviewSubEl) {
      const an = currentUsageAnalytics(data);
      const days = usageAnalyticsWindowDays(an, state.usageDays);
      const overviewSub = data
        ? `近 ${days} 天 ${fmtTokens(positive(an?.totals?.total_tokens))} Tokens · ${model?.loggedInAccounts?.length || 0} 个账号`
        : '全局统计与排行';
      if (overviewSubEl.textContent !== overviewSub) overviewSubEl.textContent = overviewSub;
    }
    syncUsageRefreshFeedback(root);
    // 仅当局部更新真正新增/销毁滑块宿主时才触发全页滑块同步回流。
    if (usageSliderHostsChanged(sliderHostsBefore, root)) syncMotionSliders();
    return true;
  }
  function redrawUsageDetailOnly() {
    // 滑块同步已由 updateUsageDetailDom 按宿主变化按需触发，这里不再无条件回流。
    return updateUsageDetailDom({resetScroll: false});
  }
  function redrawUsageSelectionDom({resetScroll = true} = {}) {
    const body = usageBody();
    const root = body?.querySelector?.('[data-usage-workbench]');
    if (!root) return false;
    const data = state.usageCache;
    const model = buildUsageWorkbenchModel(data);
    const selection = resolveUsageSelection(data, model);
    const currentValue = usageSelectionValue(selection);
    const master = root.querySelector?.('[data-usage-master]');
    const masterScroll = master?.scrollTop || 0;
    const sliderHostsBefore = captureUsageSliderHosts(root);
    for (const btn of master?.querySelectorAll?.('[data-usage-select]') || []) {
      const value = btn.dataset?.usageSelect ?? btn.getAttribute?.('data-usage-select') ?? '';
      const selected = value === currentValue;
      btn.classList?.toggle?.('is-selected', selected);
      btn.setAttribute?.('aria-pressed', String(selected));
      if (selected) btn.setAttribute?.('aria-current', 'true');
      else btn.removeAttribute?.('aria-current');
    }
    updateUsageDetailDom({resetScroll});
    if (master) master.scrollTop = masterScroll;
    if (usageSliderHostsChanged(sliderHostsBefore, root)) syncMotionSliders();
    return true;
  }
  function redrawUsageWorkbench() {
    const body = usageBody();
    if (!body) return;
    const root = body.querySelector?.('[data-usage-workbench]');
    if (!root) {
      body.innerHTML = renderUsageSheetContent();
      syncUsageMotionNumbers(usageBody());
      syncMotionSliders();
      syncUsageRefreshFeedback(body);
      return;
    }
    const master = root.querySelector?.('[data-usage-master]');
    const detail = root.querySelector?.('[data-usage-detail]');
    const mobileBody = root.querySelector?.('.usage-mobile-sheet-body');
    const masterScroll = master?.scrollTop || 0;
    const detailScroll = detail?.scrollTop || 0;
    const mobileScroll = mobileBody?.scrollTop || 0;
    const detailsState = captureUsageDetailsState(root);
    const previousNumbers = captureUsageNumbers(root);
    root.innerHTML = renderUsageWorkbenchHtml();
    restoreUsageDetailsState(root, detailsState);
    const newMaster = root.querySelector?.('[data-usage-master]');
    const newDetail = root.querySelector?.('[data-usage-detail]');
    const newMobile = root.querySelector?.('.usage-mobile-sheet-body');
    if (newMaster) newMaster.scrollTop = masterScroll;
    if (newDetail) newDetail.scrollTop = detailScroll;
    if (newMobile) newMobile.scrollTop = mobileScroll;
    syncUsageMotionNumbers(root, previousNumbers);
    syncMotionSliders();
    syncUsageRefreshFeedback(root);
  }
  function selectUsageWorkbenchItem(value, opts = {}) {
    const raw = String(value || '').trim() || 'overview';
    let next = null;
    if (raw === 'overview') next = {kind: 'overview'};
    else if (raw.startsWith('account:')) {
      const rest = raw.slice('account:'.length);
      const idx = rest.indexOf(':');
      const engine = idx >= 0 ? rest.slice(0, idx) : rest;
      const accountId = idx >= 0 ? rest.slice(idx + 1) : '';
      if (!engine) return;
      next = {kind: 'account', engine, accountId};
    } else if (raw.startsWith('provider:') || raw.startsWith('gateway:')) {
      next = {kind: 'overview'};
    } else {
      return;
    }
    const prev = state.usageSelection && typeof state.usageSelection === 'object' ? state.usageSelection : {kind: 'overview'};
    const sameAccount = prev.kind === 'account' && next.kind === 'account' && prev.engine === next.engine && String(prev.accountId ?? '') === String(next.accountId ?? '');
    state.usageSelection = next;
    if (next.kind === 'account' && !sameAccount) {
      state.usageAcctDay = '';
      state.usageAcctScope = 'range';
    }
    if (next.kind === 'provider' && prev.kind !== 'provider') state.budgetEditingId = '';
    const mobile = isUsageMobileLayout();
    if (mobile) state.usageMobileDetailOpen = true;
    else state.usageMobileDetailOpen = false;
    if (next.kind === 'gateway' && !state.gatewayDiscover && !state.gatewayDiscoverLoading && typeof loadGatewayDiscover === 'function') {
      void loadGatewayDiscover();
    }
    const body = usageBody();
    if (body?.querySelector?.('[data-usage-workbench]')) redrawUsageSelectionDom({resetScroll: true});
    else redrawUsageView();
  }
  function selectUsageAccountScope(scope) {
    if (scope === 'range') {
      state.usageAcctDay = '';
      state.usageAcctScope = 'range';
    } else {
      const todayKey = getTodayDateKeyCn();
      let nextDay = normalizeUsageDayKey(state.usageAcctDay, todayKey);
      if (!nextDay) {
        const data = state.usageCache;
        const model = buildUsageWorkbenchModel(data);
        const sel = resolveUsageSelection(data, model);
        if (sel?.kind === 'account') {
          const days = usageAnalyticsWindowDays(currentUsageAnalytics(data), state.usageDays);
          const series = getAccountDailySeries(data, sel.engine, sel.accountId, days);
          nextDay = series.some(d => d.dateKey === todayKey) ? todayKey : (series.at(-1)?.dateKey || todayKey);
        } else {
          nextDay = todayKey;
        }
      }
      state.usageAcctDay = nextDay;
      state.usageAcctScope = 'day';
    }
    if (!redrawUsageDetailOnly()) redrawUsageWorkbench();
  }
  function closeUsageMobileDrawer() {
    state.usageMobileDetailOpen = false;
    const root = usageBody()?.querySelector?.('[data-usage-workbench]');
    const drawer = root?.querySelector?.('[data-usage-mobile-drawer]');
    if (drawer) {
      drawer.classList?.remove?.('is-open');
      drawer.setAttribute?.('aria-hidden', 'true');
    }
  }
  // 兼容旧页签切换：统计映射总览，额度映射当前主账号（无账号时回退总览）。
  function setUsageTab(tab) {
    if (tab === 'analytics') {
      state.usageTab = 'analytics';
      state.usageSelection = {kind: 'overview'};
    } else if (tab === 'quotas') {
      state.usageTab = 'quotas';
      const model = buildUsageWorkbenchModel(state.usageCache);
      const mainEngine = String(state.selectedEngine || '').trim();
      const pick = model.loggedInAccounts.find(item => item.engine === mainEngine && (item.acct.is_active || item.acct.account_id === (engineGroup(item.engine)?.active || '')))
        || model.loggedInAccounts.find(item => item.engine === mainEngine)
        || model.loggedInAccounts[0];
      state.usageSelection = pick
        ? {kind: 'account', engine: pick.engine, accountId: workbenchAccountId(pick.acct)}
        : {kind: 'overview'};
      state.usageAcctDay = '';
      state.usageAcctScope = 'range';
    }
    redrawUsageView();
  }

  // 极端冷首开无缓存时展示紧凑静态骨架，沿用现有卡片边框与配色变量，不使用闪烁或毛玻璃。
  function renderUsageSkeleton() {
    const bar = (width, height = 10) => `<span style="display:block;width:${width};height:${height}px;border-radius:6px;background:var(--line);"></span>`;
    const card = inner => `<div style="border:1px solid var(--line);border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:10px;background:var(--panel-2,var(--panel));">${inner}</div>`;
    const quotaCard = card(bar('32%', 12) + bar('58%', 10) + bar('100%', 8) + bar('72%', 8));
    const kpiCard = card(bar('48%', 9) + bar('64%', 16) + bar('40%', 8));
    const body = state.usageTab === 'analytics'
      ? `<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;">${kpiCard}${kpiCard}${kpiCard}</div>${card(bar('28%', 11) + '<span style="display:block;height:96px;border-radius:8px;background:var(--line);"></span>')}`
      : `${quotaCard}${quotaCard}`;
    return `<div class="usage-skeleton" aria-busy="true" style="display:flex;flex-direction:column;gap:10px;">${body}<div style="padding:4px 0 8px;text-align:center;font-size:12px;color:var(--ink-3);">正在读取配额、积分与统计数据…</div></div>`;
  }

  function renderUsageTopRow() {
    return `
      <div class="usage-top-row">
        <div class="seg-tabs is-two" style="flex:1;">
          <button type="button" class="seg-tab ${state.usageTab === 'quotas' ? 'is-active' : ''}" data-usage-tab="quotas" aria-pressed="${state.usageTab === 'quotas'}">额度与余额</button>
          <button type="button" class="seg-tab ${state.usageTab === 'analytics' ? 'is-active' : ''}" data-usage-tab="analytics" aria-pressed="${state.usageTab === 'analytics'}">消耗统计</button>
        </div>
        ${usageRefreshButton()}
      </div>
    `;
  }

  function renderUsageSheetContent() {
    return `<div class="usage-workbench" data-usage-workbench>${renderUsageWorkbenchHtml()}</div>`;
  }

  function renderUsageSheetPane() {
    const data = state.usageCache;
    if (!data) return renderUsageSkeleton();

    if (state.usageTab === 'quotas') {
      const uninstalledEngines = new Set((state.engines || []).filter((e) => e && e.installed === false).map((e) => e.id));
      const allQuotas = (data.quotas || []).filter((q) => {
        if (!q) return false;
        const uninstalled = q.installed === false || uninstalledEngines.has(q.engine);
        return !uninstalled || q.logged_in === true || q.is_gateway_binding === true;
      });
      // 历史对话不代表当前已授权：只有主卡或子账号明确已登录才进入官方订阅配额主区。
      const isLoggedQuota = (q) => q.logged_in === true
        || (Array.isArray(q.accounts_quotas) && q.accounts_quotas.some(a => a && a.logged_in === true));
      const primary = allQuotas.filter(isLoggedQuota);
      const idle = allQuotas.filter((q) => !isLoggedQuota(q));
      const providers = (data.custom_providers || state.customProviders || []).filter(p => p && p.has_key);
      const {byProvider, mergedEngines} = collectMountedEnginesByProvider(allQuotas, providers);
      // 按 last_used_at 降序置顶最近使用的引擎，其余已登录引擎收进「其它引擎」折叠区。
      const rankedPrimary = primary.map((q, index) => ({ q, index, lastUsed: quotaEngineLastUsedMs(q, data) }))
        .sort((a, b) => (b.lastUsed - a.lastUsed) || (a.index - b.index));
      const hasRecentUsage = rankedPrimary.some(item => item.lastUsed > 0);
      const topPrimary = hasRecentUsage ? rankedPrimary.filter(item => item.lastUsed > 0) : rankedPrimary;
      const otherPrimary = hasRecentUsage ? rankedPrimary.filter(item => item.lastUsed <= 0) : [];
      const orderedPrimary = [...topPrimary, ...otherPrimary].map(item => item.q);
      // 单账号挂载的引擎已聚合进渠道卡，原生分组不再重复绘制。
      const topNative = topPrimary.filter(item => !mergedEngines.has(item.q.engine));
      const otherNative = otherPrimary.filter(item => !mergedEngines.has(item.q.engine));
      const nativeSection = topNative.length
        ? `<section class="usage-group" aria-label="官方订阅配额"><div class="usage-sec-head"><h4>官方订阅配额</h4></div>${topNative.map((item) => renderQuotaCard(item.q)).join('')}</section>`
        : '';
      const otherSection = otherNative.length
        ? `<details class="usage-other-engines"><summary><span>其它服务</span><span class="subtle-tag">${otherNative.length} 个</span></summary><div class="usage-other-engines-list">${otherNative.map((item) => renderQuotaCard(item.q)).join('')}</div></details>`
        : '';
      const idleHtml = idle.length
        ? `<details class="usage-unauth-group"><summary><span>未登录服务</span><span class="subtle-tag">${idle.length} 个未授权</span></summary><div class="usage-unauth-list">${idle.map((q) => renderQuotaCard(q)).join('')}</div></details>`
        : '';
      // 顶部总览每个引擎一行，展示当前账号、最紧张窗口剩余比例、重置时间与更新时间。
      const overviewHtml = renderUsageOverviewBar(orderedPrimary, data);
      // 顶部只保留真实 429 限流提示，不再展示重复计数摘要条。
      const cooldownBanner = renderUsageCooldownBanner(data.active_cooldowns);
      return `${overviewHtml}${cooldownBanner}${nativeSection}${otherSection}${renderProviderBudgets(data.custom_providers || state.customProviders, '', byProvider)}${renderGatewayUsageCards(data.gateways)}${idleHtml}`;
    }

    return `<div id="usageAnalyticsPane">${renderUsageAnalyticsPane(data)}</div>`;
  }

  function renderUsageExitTrafficCard(data = state.usageCache) {
    const traffic = Array.isArray(data?.exit_traffic)
      ? data.exit_traffic.filter(item => item && typeof item === 'object')
      : [];
    if (!traffic.length) return '';
    const rows = traffic.map(item => {
      const name = String(item.name || item.short_name || item.id || '出口线路');
      const ip = String(item.ip || '').trim();
      const online = item.ok !== false;
      const totalBytes = positive(item.tx_bytes) + positive(item.rx_bytes);
      const conns = positive(item.total_conns);
      const blocked = positive(item.blocked_conns);
      const meta = [
        ip ? `IP ${ip}` : 'IP —',
        `${conns} 连接`,
        blocked ? `拦截 ${blocked}` : '',
      ].filter(Boolean).join(' · ');
      return `<div class="share-row"${item.id ? ` data-exit-id="${escapeHtml(item.id)}"` : ''}>
        <div class="share-top">
          <span class="share-label" style="display:inline-flex;align-items:center;gap:6px;"><span class="usage-dot ${online ? 'is-ok' : 'is-warn'}" aria-hidden="true"></span><span>${escapeHtml(name)} · ${online ? '在线' : '离线'}</span></span>
          <span class="share-val mono">${escapeHtml(fmtBytes(totalBytes))}</span>
        </div>
        <div class="share-top">
          <span class="share-label mono">${escapeHtml(meta)}</span>
        </div>
      </div>`;
    }).join('');
    return `<section class="chart-card usage-exit-card" aria-label="出口流量" data-usage-exit-traffic>
      <div class="breakdown-sec-title"><span>出口流量</span></div>
      ${rows}
    </section>`;
  }

  function renderUsageAnalyticsPane(data = state.usageCache) {
    const an = currentUsageAnalytics(data);
    const tot = an.totals || {};
    const daily = an.daily || [];
    const days = usageAnalyticsWindowDays(an, state.usageDays);
    const switchingDays = usageDaysSwitchBusy(an);

    return `
      <div class="chart-card usage-trend-card${switchingDays ? ' is-switching-days' : ''}"${switchingDays ? ' aria-busy="true"' : ''}>
        <div class="chart-head">
          <div class="chart-head-left"><strong>每日用量趋势</strong></div>
          <div class="chart-head-controls">
            <div class="effort-pills is-seg-group">
              <button type="button" class="mini-seg ${state.usageDays === 7 ? 'is-active' : ''}" data-usage-days="7" aria-pressed="${state.usageDays === 7}">7天</button>
              <button type="button" class="mini-seg ${state.usageDays === 30 ? 'is-active' : ''}" data-usage-days="30" aria-pressed="${state.usageDays === 30}">30天</button>
            </div>
          </div>
        </div>
        <div class="usage-trend-body">
          ${renderTrendPanel(daily, tot, days)}
          ${renderTrendSvg(daily)}
        </div>
      </div>

      <div id="usageScopeDetails">${renderUsageRankingCard(an, data?.by_model, an)}</div>
      ${renderUsageExitTrafficCard(data)}
    `;
  }

  // 面板可见时的节流静默统计刷新：首个事件立即触发，窗口内后续事件合并为尾部一次，保持按钮不抖动。
  let usageAnalyticsLiveRefreshTimer = null;
  let usageAnalyticsLiveRefreshAt = 0;
  function scheduleUsageAnalyticsRefresh(delay = 600) {
    if (typeof usageVisible !== 'function' || !usageVisible()) return;
    if (!(state.usageTab === 'analytics' || usageBody()?.querySelector?.('[data-usage-workbench]'))) return;
    if (typeof refreshUsageAnalyticsOnly !== 'function') return;
    const interval = Math.max(0, Number(delay) || 600);
    const now = Date.now();
    const run = () => {
      usageAnalyticsLiveRefreshAt = Date.now();
      state.usageAnalyticsStale = false;
      void refreshUsageAnalyticsOnly({force: false, manual: false});
    };
    if (now - usageAnalyticsLiveRefreshAt >= interval) {
      if (usageAnalyticsLiveRefreshTimer && typeof clearTimeout === 'function') {
        clearTimeout(usageAnalyticsLiveRefreshTimer);
        usageAnalyticsLiveRefreshTimer = null;
      }
      run();
      return;
    }
    if (typeof setTimeout !== 'function') return;
    if (usageAnalyticsLiveRefreshTimer && typeof clearTimeout === 'function') clearTimeout(usageAnalyticsLiveRefreshTimer);
    usageAnalyticsLiveRefreshTimer = setTimeout(() => {
      usageAnalyticsLiveRefreshTimer = null;
      if (!usageVisible()) return;
      if (!(state.usageTab === 'analytics' || usageBody()?.querySelector?.('[data-usage-workbench]'))) return;
      run();
    }, Math.max(50, interval - (now - usageAnalyticsLiveRefreshAt)));
  }

  async function openUsageSheet(forceRefresh = false, initialTab = '', queryAgy = false) {
    state.budgetEditingId = '';
    state.gwDetailOpen = false;
    // 旧 tab 入参统一映射到新工作台：默认选中「全局趋势与排行」，渠道定位由 openUsageBudget 在打开后完成。
    if (initialTab) state.usageTab = initialTab;
    state.usageSelection = {kind: 'overview'};
    state.usageAcctDay = '';
    state.usageAcctScope = 'range';
    state.usageMobileDetailOpen = false;
    openSheet('用量与配额', renderUsageSheetContent(), true);
    syncUsageRefreshFeedback(usageBody());
    applyUsageSplitPanelClass();
    syncUsageMotionNumbers(usageBody());
    syncMotionSliders();
    const analytics = state.usageCache?.analytics || state.usageCache?.usage;
    const hasAnalytics = Boolean(analytics && typeof analytics === 'object'
      && (Array.isArray(analytics.daily) || analytics.totals || analytics.days != null));
    const days = Number(state.usageDays) === 30 ? 30 : 7;
    const staleDays = hasAnalytics && Number(analytics.days) !== days;
    const staleDay = hasAnalytics && isUsageAnalyticsStaleDay(analytics, getTodayDateKeyCn());
    // 无有效统计时自动拉取完整 /api/usage/summary?days=<days>，避免 analytics_only 返回空统计。
    if (!hasAnalytics || staleDays) return refreshUsageView(forceRefresh, queryAgy, false);
    if (staleDay && !state.usageAnalyticsStale && !forceRefresh && state.usageStale) {
      // 配额与统计同时过期时跨天旧统计视为过期：在下一微任务立即触发刷新，不阻塞弹窗首帧渲染。
      state.usageAnalyticsStale = true;
      const refresh = () => refreshUsageView(forceRefresh, queryAgy, false);
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(() => { void refresh(); });
        return true;
      }
      return refresh();
    }
    if (staleDay) state.usageAnalyticsStale = true;
    if (forceRefresh) return refreshUsageView(true, queryAgy, true);
    // 配额与统计同时过期时优先拉完整汇总，一次同时刷新配额与统计。
    if (state.usageStale) return refreshUsageView(false, queryAgy, false);
    // 仅统计过期（如首屏 quotas_only 预热完成后）时只补拉 analytics_only 统计。
    if (state.usageAnalyticsStale) return refreshUsageAnalyticsOnly({force: false, manual: false});
    // 缓存已新鲜但缺少周期消耗数据时，自动补拉一次 analytics_only，补齐 429 与国际站周期。
    if (!state.usageStale && !state.usageAnalyticsStale) {
      const cachedQuotas = Array.isArray(state.usageCache?.quotas) ? state.usageCache.quotas : [];
      const needsCycleRefresh = cachedQuotas.some(card => {
        if (!card || typeof card !== 'object') return false;
        const engine = String(card.engine || '').trim();
        if (card.logged_in === true && hasActive429State(card)) return true;
        const cardIsIntl = uiWorkbuddyIntl(engine)
          || (uiWorkbuddyFamily(engine) && String(card.site || '').trim().toLowerCase() === 'international');
        const hasChildAccounts = Array.isArray(card.accounts_quotas) && card.accounts_quotas.length > 0;
        if (!hasChildAccounts && card.logged_in === true && cardIsIntl && !resolveAccountCycleUsage(card, null)) return true;
        const accounts = hasChildAccounts
          ? card.accounts_quotas
          : (Array.isArray(card.accounts) && card.accounts.length ? card.accounts : [card]);
        return accounts.some(acct => {
          if (!acct || typeof acct !== 'object') return false;
          const logged = acct.logged_in === true
            || (acct.logged_in === undefined && card.logged_in === true);
          if (!logged) return false;
          const cdState = getAccountCooldownState(acct, Array.isArray(acct.cooldowns) ? acct.cooldowns : null);
          if (cdState.anyLimited || hasActive429State(acct)) return true;
          const cycle = resolveAccountCycleUsage(acct, card);
          const acctIsIntl = uiWorkbuddyIntl(engine)
            || (uiWorkbuddyFamily(engine) && String(acct.site || card.site || '').trim().toLowerCase() === 'international');
          return acctIsIntl && !cycle;
        });
      });
      if (needsCycleRefresh) {
        void refreshUsageAnalyticsOnly({force: false, manual: false});
      }
    }
    return true;
  }

  // 统计页独立请求：只取 analytics_only 统计，绝不触发配额、账号、余额、出口或网关探测。
  async function refreshUsageAnalyticsOnly(opts = {}) {
    const force = opts?.force === true;
    const manual = opts?.manual === true;
    const requestedDays = Number(opts?.days);
    const days = [7, 30].includes(requestedDays) ? requestedDays : state.usageDays;
    if (!force && usageDaysSwitch?.days === days) {
      const switched = await usageDaysSwitch.promise;
      if (state.usageDays !== days) return Boolean(switched);
      if (switched) return true;
      // 切换失败但窗口未回滚且缓存仍未对齐时，继续发起本次轻量统计请求自愈补齐。
      if (Number(currentUsageAnalytics()?.days) === days) return false;
    }
    const active = usageAnalyticsLoad?.days === days && usageAnalyticsLoad.seq === usageAnalyticsSeq
      ? usageAnalyticsLoad : null;
    if (active && (!force || active.force)) {
      if (manual && (usageFeedback?.seq !== active.seq || usageFeedback.phase !== 'busy')) {
        const feedback = beginUsageFeedback(active.seq);
        void active.promise.then(ok => finishUsageFeedback(feedback, ok ? 'done' : 'error'));
      }
      return active.promise;
    }
    const seq = ++usageAnalyticsSeq;
    const flight = {seq, days, force, promise: null};
    usageAnalyticsLoad = flight;
    // 统计页反馈沿用当前全局刷新序号，避免打断并行的配额强刷请求。
    const feedback = manual ? beginUsageFeedback(state.usageReqSeq) : null;
    flight.promise = (async () => {
      let phase = 'error';
      try {
        const res = await apiFetch(`/api/usage/summary?days=${days}&analytics_only=1`, {silent:true});
        if (seq !== usageAnalyticsSeq || state.usageDays !== days) return false;
        const analytics = res?.analytics || res?.usage;
        if (Number(res?.days ?? analytics?.days) !== days || Number(analytics?.days) !== days) return false;
        const payload = {analytics, usage: analytics};
        if (state.usageCache) {
          // 仅合并统计字段，配额、渠道、网关、出口与预测快照继续沿用本地缓存。
          const nextCache = {...state.usageCache, ...payload, cache_schema_version: USAGE_CACHE_SCHEMA_VERSION};
          mergeUsageAnalyticsByDays(state.usageCache, nextCache);
          state.usageCache = nextCache;
        } else {
          const nextCache = {analytics, usage: analytics, cache_schema_version: USAGE_CACHE_SCHEMA_VERSION};
          mergeUsageAnalyticsByDays(null, nextCache);
          state.usageCache = nextCache;
        }
        if (Array.isArray(res?.account_cycles) && res.account_cycles.length) {
          // analytics_only 响应带回账号周期时，原位回填配额缓存并同步账号配额桶。
          applyAccountCyclesToCache(state.usageCache, res.account_cycles);
        }
        state.usageAnalyticsStale = false;
        persistUsageSnapshot();
        refreshOverview();
        if (usageVisible() && (state.usageTab === 'analytics' || usageBody()?.querySelector?.('[data-usage-workbench]'))) {
          if (usageBody()?.querySelector?.('[data-usage-workbench]')) redrawUsageDetailOnly();
          else redrawUsageAnalyticsPane();
        }
        scheduleUsageDaysPrefetch(days);
        phase = 'done';
        return true;
      } catch (err) {
        state.usageAnalyticsStale = true;
        if (seq === usageAnalyticsSeq && state.usageDays === days && usageVisible() && !state.usageCache) {
          usageBody().innerHTML = `<div class="err-banner">${escapeHtml(err?.message || '统计加载失败')}</div>`;
        }
        return false;
      } finally {
        if (usageAnalyticsLoad === flight) usageAnalyticsLoad = null;
        if (feedback) finishUsageFeedback(feedback, phase);
      }
    })();
    return flight.promise;
  }

  async function refreshUsageView(forceRefresh = false, queryAgy = false, forceQuota = forceRefresh, quotaSnapshotOnly = false) {
    const days = state.usageDays;
    // 广播后的轻量配额回填不推进 usageReqSeq，避免覆盖「✓ 刷新完成」的按钮反馈。
    if (quotaSnapshotOnly) {
      const backfilling = state.usageQuotaBackfill?.days === days ? state.usageQuotaBackfill : null;
      if (backfilling) return backfilling.promise;
    }
    const workbenchMounted = Boolean(usageBody()?.querySelector?.('[data-usage-workbench]'));
    // 旧统计页任何刷新（手动、过期补拉、天数切换后的补取）统一走独立 analytics_only，不触碰配额；新工作台冷启动需全量 summary。
    if (!workbenchMounted && state.usageTab === 'analytics' && !quotaSnapshotOnly && !forceQuota) {
      const currentAnalytics = state.usageCache?.analytics || state.usageCache?.usage || {};
      const needsAnalytics = Boolean(state.usageAnalyticsStale) || Number(currentAnalytics.days) !== days;
      if (!forceRefresh && !needsAnalytics) return true;
      return refreshUsageAnalyticsOnly({ force: forceRefresh, manual: forceRefresh, days });
    }
    // WS 刷新等待当前天数切换落盘后再发全量请求，避免其序号让轻量切换结果被丢弃。
    if (!forceRefresh && !forceQuota && usageDaysSwitch?.days === days) {
      const switched = await usageDaysSwitch.promise;
      if (state.usageDays !== days) return switched;
      if (switched) return switched;
      const aligned = typeof currentUsageAnalytics === 'function'
        ? currentUsageAnalytics()
        : (state.usageCache?.analytics || state.usageCache?.usage || {});
      // 切换未成功但窗口仍停留目标且缓存未对齐时，继续走后续请求自愈补齐。
      if (Number(aligned?.days) === days) return false;
    }
    const currentAnalytics = typeof currentUsageAnalytics === 'function'
      ? currentUsageAnalytics()
      : (state.usageCache?.analytics || state.usageCache?.usage || {});
    const fetchNeeded = quotaSnapshotOnly || !state.usageCache || state.usageStale || state.usageAnalyticsStale || forceRefresh || forceQuota || Number(currentAnalytics.days) !== days;
    if (!fetchNeeded) return true;
    const active = quotaSnapshotOnly ? null : (usageLoad?.seq === state.usageReqSeq ? usageLoad : null);
    // 配额强刷在途时统计请求仍可并行完成。
    const parallelStats = !quotaSnapshotOnly && forceRefresh && !forceQuota && active?.force;
    if (active && (!forceQuota || active.force) && !parallelStats) {
      active.startAgy(queryAgy);
      if (forceRefresh && (usageFeedback?.seq !== active.seq || usageFeedback.phase !== 'busy')) {
        const feedback = beginUsageFeedback(active.seq);
        void active.promise.then(ok => finishUsageFeedback(feedback, ok ? 'done' : 'error'));
      }
      return active.promise;
    }
    // 静默回填沿用当前序号；普通请求仍推进序号，丢弃过期响应。
    const seq = quotaSnapshotOnly || parallelStats ? state.usageReqSeq : ++state.usageReqSeq, revision = agyRevision, acctRev = accountQuotaRevision, budgetRev = providerBudgetRevision;
    const manualQuotas = forceRefresh && forceQuota && state.usageTab === 'quotas' && !workbenchMounted;
    const quotasOnly = quotaSnapshotOnly || manualQuotas;
    // 新用量工作台手动「刷新全部」开启流式多引擎刷新，仍保持 quotasOnly 原逻辑不变。
    const streamMulti = manualQuotas || (workbenchMounted && forceRefresh && forceQuota);
    let wantsAgy = false, startedAgy = false;
    const startAgy = wanted => {
      wantsAgy ||= wanted;
      if (!wantsAgy || startedAgy) return;
      const agy = agyCard(state.usageCache);
      // 账号数同时参考账号组、卡头统计、汇总子列表与账号配额缓存，任一来源命中多账号即按多账号处理。
      const agyCount = Math.max(
        engineGroup('agy')?.items?.length || 0,
        Number(agy?.account_count || 0),
        Array.isArray(agy?.accounts_quotas) ? agy.accounts_quotas.length : 0,
        Array.isArray(state.accountQuotas?.agy?.accounts) ? state.accountQuotas.agy.accounts.length : 0
      );
      if (agyCount > 1) {
        // 按账号清单逐号并发：快号先回先显，慢号或超时号只更新自己的账号行。
        const accountIds = [];
        const seen = new Set();
        const collect = (list, idKey) => {
          for (const item of Array.isArray(list) ? list : []) {
            if (item?.logged_in !== true) continue;
            const id = String(item?.[idKey] || '').trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            accountIds.push(id);
          }
        };
        collect(agy?.accounts_quotas, 'account_id');
        collect(state.accountQuotas?.agy?.accounts, 'account_id');
        collect(engineGroup('agy')?.items, 'id');
        if (accountIds.length && typeof queryEngineQuota === 'function') {
          startedAgy = true;
          for (const id of accountIds) void queryEngineQuota('agy', {account: id});
          return;
        }
        const anyLoggedIn = (Array.isArray(agy?.accounts_quotas) && agy.accounts_quotas.some(item => item?.logged_in))
          || (Array.isArray(state.accountQuotas?.agy?.accounts) && state.accountQuotas.agy.accounts.some(item => item?.logged_in));
        if ((anyLoggedIn || agy?.logged_in) && typeof loadEngineAccountQuotas === 'function') {
          startedAgy = true;
          // 账号身份不完整时保留原有批量刷新兜底，避免漏查或误查。
          void loadEngineAccountQuotas('agy', true, false);
        }
        return;
      }
      // 单账号或缺少多账号上下文时保持原有单卡查询契约。
      if (agy?.logged_in) {
        startedAgy = true;
        void queryAgyQuota();
      }
    };
    const flight = {seq, days, force:forceQuota, startAgy,
      workbenchStream: Boolean(workbenchMounted && streamMulti),
      wsRefreshedDuringFlight: false,
      wsRefreshedForced: false};
    if (quotaSnapshotOnly) state.usageQuotaBackfill = flight;
    else if (!parallelStats) usageLoad = flight;
    const feedback = forceRefresh ? beginUsageFeedback(seq) : null;
    startAgy(queryAgy);
    flight.promise = (async () => {
      let phase = 'error';
      try {
        const summaryUrl = `/api/usage/summary?days=${days}&force_quota=${forceQuota ? 'true' : 'false'}${quotasOnly ? '&quotas_only=1' : ''}${streamMulti ? '&stream_multi=1' : ''}`;
        const res = await apiFetch(summaryUrl, {silent:true});
        if (seq !== state.usageReqSeq || state.usageDays !== days) return false;
        const resAnalytics = res?.analytics || res?.usage;
        // quotas_only 合法地没有 analytics，不能把它误判成过期窗口而丢弃卡片。
        if (res?.days != null && Number(res.days) !== days) return false;
        if (!(res?.quotas_only === true && !resAnalytics) && Number(resAnalytics?.days) !== days) return false;
        if (budgetRev !== providerBudgetRevision) res.custom_providers = state.customProviders;
        if (parallelStats) {
          const stats = {analytics:resAnalytics, usage:resAnalytics};
          if (Object.hasOwn(res, 'exit_traffic')) stats.exit_traffic = res.exit_traffic;
          if (res.custom_providers) stats.custom_providers = res.custom_providers;
          active.stats = stats;
          if (state.usageCache) {
            const nextCache = {...state.usageCache, ...stats, cache_schema_version: USAGE_CACHE_SCHEMA_VERSION};
            mergeUsageAnalyticsByDays(state.usageCache, nextCache);
            state.usageCache = nextCache;
            persistUsageSnapshot();
          } else {
            applyUsageSummary({...res, ...stats}, revision, acctRev);
          }
        } else {
          applyUsageSummary(flight.stats ? {...res, ...flight.stats, custom_providers:res.custom_providers} : res, revision, acctRev);
        }
        startAgy(queryAgy);
        if (res.custom_providers) state.customProviders = res.custom_providers;
        refreshOverview();
        redrawUsageView();
        // 配额轻量回填不得顺带触发统计预取，保证零统计重算。
        if (!quotasOnly) scheduleUsageDaysPrefetch(days);
        phase = 'done';
        return true;
      } catch (err) {
        if (seq === state.usageReqSeq && usageVisible() && !state.usageCache) {
          usageBody().innerHTML = `<div class="err-banner">${escapeHtml(err.message)}</div>`;
        }
        return false;
      } finally {
        if (usageLoad === flight) usageLoad = null;
        if (state.usageQuotaBackfill === flight) state.usageQuotaBackfill = null;
        if (feedback) finishUsageFeedback(feedback, phase);
        // 工作台流式请求在途期间已收到 WS 广播：解除 busy 后延迟补拉轻量配额快照，避免极速后端漏回填。
        if (flight.workbenchStream && flight.wsRefreshedDuringFlight && usageVisible()) {
          if (usageWorkbenchBackfillTimer && typeof clearTimeout === 'function') clearTimeout(usageWorkbenchBackfillTimer);
          usageWorkbenchBackfillTimer = setTimeout(() => {
            usageWorkbenchBackfillTimer = null;
            if (!usageVisible()) return;
            // 展示期允许回填；仅新的 busy 或远端强刷在途时让路。
            if (usageFeedback?.phase === 'busy' || usageLoad?.force) return;
            void refreshUsageView(false, false, false, true);
          }, flight.wsRefreshedForced ? 180 : 400);
        }
      }
    })();
    return flight.promise;
  }

  // 首屏空闲静默预热：只读 quotas_only 缓存，绝不触发后台强制全量刷新。
  function prewarmUsageSnapshot() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return Promise.resolve(false);
    if (state.usageCache && !state.usageStale) return Promise.resolve(true);
    const revision = agyRevision;
    const acctRev = accountQuotaRevision;
    return Promise.resolve((async () => {
      try {
        const res = await apiFetch(`/api/usage/summary?days=${state.usageDays}&quotas_only=1`, { silent: true });
        if (!res || typeof res !== 'object') return false;
        const switching = Boolean(usageDaysSwitch && usageDaysSwitch.days === Number(state.usageDays) && !usageDaysSwitch.settled);
        const localFresh = Boolean(state.usageCache && state.usageAnalyticsStale !== true
          && Number(currentUsageAnalytics()?.days) === Number(state.usageDays));
        if (state.usageCache && (switching || localFresh)) {
          // 切换在途或本地已有新鲜统计时仅安全合并配额，保留统计引用、归档与新鲜度标记。
          const previousAnalytics = state.usageCache.analytics;
          const previousUsage = state.usageCache.usage;
          const previousByDays = state.usageCache.analytics_by_days;
          const previousStale = state.usageAnalyticsStale;
          const quotaOnlyRes = {
            ...res,
            quotas_only: true,
            analytics: previousAnalytics,
            usage: previousUsage,
            ...(previousByDays !== undefined ? {analytics_by_days: previousByDays} : {}),
          };
          applyUsageSummary(quotaOnlyRes, revision, acctRev);
          if (state.usageCache) {
            state.usageCache.analytics = previousAnalytics;
            state.usageCache.usage = previousUsage;
            if (previousByDays !== undefined) state.usageCache.analytics_by_days = previousByDays;
            else delete state.usageCache.analytics_by_days;
          }
          state.usageAnalyticsStale = previousStale;
          persistUsageSnapshot();
          if (usageVisible()) {
            redrawUsageView();
            if (switching) syncUsageDaysControlsDom(state.usageDays, true);
          }
          refreshOverview();
          return true;
        }
        applyUsageSummary(res, revision, acctRev);
        if (usageVisible()) {
          redrawUsageView();
          if (usageDaysSwitch && usageDaysSwitch.days === Number(state.usageDays) && !usageDaysSwitch.settled) {
            syncUsageDaysControlsDom(state.usageDays, true);
          }
        }
        refreshOverview();
        return true;
      } catch (_) {
        return false;
      }
    })());
  }

  let usagePrewarmScheduled = false;
  let usagePrewarmTimer = null;
  let usagePrewarmIdleId = null;
  function scheduleUsagePrewarm(delay = 1500) {
    if (usagePrewarmScheduled) return;
    usagePrewarmScheduled = true;
    const run = () => {
      usagePrewarmScheduled = false;
      usagePrewarmTimer = null;
      usagePrewarmIdleId = null;
      void prewarmUsageSnapshot();
    };
    usagePrewarmTimer = setTimeout(() => {
      usagePrewarmTimer = null;
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        usagePrewarmIdleId = window.requestIdleCallback(run, { timeout: 2000 });
      } else {
        run();
      }
    }, delay);
  }

  let keyDraft = {};
  function openGlmKeySheet(config=state.glmConfig, account=config.account || 'default') {
    keyDraft={engine:'glm',config,account};
    state.glmDraftSite = config.site || 'cn';
    renderGlmKeySheet();
  }

  function renderGlmKeySheet() {
    const site = state.glmDraftSite;
    openSheet(
      '配置智谱密钥 · '+accountName('glm',keyDraft.account),
      `<div style="font-size:12.5px;color:var(--ink-2);line-height:1.55;">
         填入智谱<strong>个人/团队编程套餐 (Coding Plan)</strong> 专属 API Key，系统通过隔离环境驱动原生 Claude CLI（绝不污染官方 Claude 账号），并实时展示 5h 与周限额百分比进度条。
       </div>
       <div>
         <span class="field-label">套餐所属站点</span>
         <div class="effort-pills">
           <button type="button" class="mini-seg ${site === 'cn' ? 'is-active' : ''}" data-glm-site="cn">国内站 (open.bigmodel.cn)</button>
           <button type="button" class="mini-seg ${site === 'intl' ? 'is-active' : ''}" data-glm-site="intl">国际站 (api.z.ai)</button>
         </div>
       </div>
       <form id="glmKeyForm" style="display:flex;flex-direction:column;gap:10px;">
         <input id="glmKeyInp" type="password" class="clean-input mono" placeholder="${keyDraft.config.has_key ? '当前已配置 ' + escapeHtml(keyDraft.config.masked_key) + '（输入新 Key 覆盖）' : '粘贴智谱 Coding Plan API Key'}" />
         <div style="display:flex;justify-content:space-between;gap:8px;">
           ${keyDraft.config.has_key ? `<button type="button" class="soft-btn is-danger" id="clearGlmKeyBtn">清除已存密钥</button>` : `<span></span>`}
           <button type="submit" class="solid-btn">保存并同步配额</button>
         </div>
       </form>`
    );
  }

  function openKimiKeySheet(config=state.kimiConfig, account=config.account || 'default') {
    keyDraft={engine:'kimi',config,account};
    openSheet(
      '配置 Kimi 授权 · '+accountName('kimi',keyDraft.account),
      `<div style="font-size:12.5px;color:var(--ink-2);line-height:1.55;">
         Kimi Code CLI 2.10.0 支持两种授权方式：在终端运行 <code>kimi login</code> 扫码登录中国站 kimi.com 或国际站 kimi.ai，也可直接粘贴 <code>sk-kimi-...</code> API Key。两种方式均可实时读取 5h 与周限额。
       </div>
       <div style="display:flex;gap:8px;">
         <button type="button" class="soft-btn is-accent" data-login-engine="kimi">打开内置终端扫码 (kimi login)</button>
       </div>
       <form id="kimiKeyForm" style="display:flex;flex-direction:column;gap:10px;padding-top:6px;border-top:1px solid var(--line);">
         <input id="kimiKeyInp" type="password" class="clean-input mono" placeholder="${config.has_key ? '当前已配置 ' + escapeHtml(config.masked_key) + '（输入新 Key 覆盖）' : '或粘贴专属 API Key'}" />
         <div style="display:flex;justify-content:space-between;gap:8px;">
           ${config.has_key ? `<button type="button" class="soft-btn is-danger" id="clearKimiKeyBtn">清除密钥</button>` : `<span></span>`}
           <button type="submit" class="solid-btn">保存密钥</button>
         </div>
       </form>`
    );
  }

  function turnBill(turns) {
    if (!turns.length) return '<p class="quota-note bill-empty">暂无逐轮记录</p>';
    const head = ['轮次', '模型', ...phaseLabels.map(label => label.replace(/与.*$/, '')), '费用'];
    const body = turns.map(turn => {
      const meta = [turn.time, turn.duration, turn.source].filter(Boolean).join(' · ');
      const phases = phaseKeys.map((key, index) => {
        const tokens = positive(turn.phases[key]?.tokens);
        return `<td class="bill-phase${tokens ? '' : ' is-zero'}" data-label="${escapeHtml(head[index + 2])}"><span class="bill-dot stage-${key}" aria-hidden="true"></span>${fmtTokens(tokens)}</td>`;
      }).join('');
      const empty = phaseKeys.every(key => !positive(turn.phases[key]?.tokens));
      // 仅当轮存在有效子代理消耗时在模型单元格内追加紧凑小行，不新增表格列。
      const subLine = turn.subCount > 0 && turn.subTokens > 0
        ? `<small class="bill-turn-sub">子代理(${turn.subCount}) +${fmtTokens(turn.subTokens)}</small>` : '';
      return `<tr${empty ? ' class="is-empty"' : ''}><td class="bill-no">#${turn.no}</td><td class="bill-model"><strong data-no="#${turn.no}">${escapeHtml(turn.model)}</strong>${meta ? `<small>${escapeHtml(meta)}</small>` : ''}${subLine}</td>${phases}<td class="bill-cost${turn.known ? '' : ' is-unknown'}">${escapeHtml(costLabel(turn.cost, turn.known))}</td></tr>`;
    }).join('');
    return `<div class="bill-scroll is-model-bill is-turn-bill"><table class="bill-table"><thead><tr>${head.map(label => `<th>${escapeHtml(label)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
  }
  function modelBill(rows) {
    const normalized = [...rows].map(row => {
      // 所有引擎都优先采用服务端已落库的已知费率与费用，除非用户对该模型覆写了单价。
      const serverKnown = row.pricing?.pricing_known === true
        && typeof row.cost_usd === 'number' && Number.isFinite(row.cost_usd) && !hasUserPriceOverride(row.model);
      if (serverKnown)
        return {row, price:row.pricing, cost:row.cost_usd, known:row.cost_known ?? true};
      const calc = calcModelCostUsd(row.model, row.engine, row.input_tokens, row.cached_tokens, row.output_tokens, row.cost_usd);
      const price = calc.pricing.pricing_known ? calc.pricing : (row.pricing?.pricing_known ? row.pricing : calc.pricing);
      const cost = calc.pricing.pricing_known ? calc.cost : (row.cost_usd > 0 ? row.cost_usd : calc.cost);
      const known = calc.pricing.pricing_known || (row.cost_known ?? calc.known ?? price.pricing_known);
      return { row, price, cost, known };
    }).sort((a, b) => b.cost - a.cost);
    if (!normalized.length) return '<p class="quota-note bill-empty">暂无模型计费记录</p>';
    const total = {turns:0, fresh:0, cached:0, output:0, cost:0, known:true};
    const exact = ([fresh, cached, output]) => `新增输入 ${fresh.toLocaleString('en-US')} · 缓存 ${cached.toLocaleString('en-US')} · 输出 ${output.toLocaleString('en-US')}`;
    const tokenCell = parts => `<td class="bill-tokens" data-label="新增 / 缓存 / 输出" title="${escapeHtml(exact(parts))}"><span class="bill-tri">${parts.map(fmtTokens).join('<span class="bill-sep"> / </span>')}</span></td>`;
    const cacheCell = row => {
      const pct = modelCacheHitPct(row);
      return `<td class="bill-cache ${cacheHitTone(pct)}" data-label="缓存"><span class="bill-dot" aria-hidden="true"></span>${fmtCacheHitPct(pct)}</td>`;
    };
    const modelCell = (name, sub, rawId = '') => `<td class="bill-model"${rawId ? ` title="${escapeHtml(rawId)}"` : ''}><strong>${escapeHtml(name)}</strong>${sub ? `<small>${escapeHtml(sub)}</small>` : ''}</td>`;
    const body = normalized.map(({ row, price, cost, known }) => {
      const input = positive(row.input_tokens), cached = Math.min(input, positive(row.cached_tokens)), output = positive(row.output_tokens);
      const parts = [input - cached, cached, output], turns = positive(row.turns ?? row.turn_count);
      total.turns += turns; total.fresh += parts[0]; total.cached += cached; total.output += output;
      total.cost += positive(cost); total.known &&= Boolean(known);
      const rates = price.pricing_known ? [price.in_per_1m, price.cache_per_1m, price.out_per_1m].join(' / ') : '—';
      const rawModel = String(row.model || '默认');
      const friendlyModel = formatFriendlyModelName(rawModel, row.display_name || row.model_label);
      return `<tr${input || output ? '' : ' class="is-empty"'}>${modelCell(friendlyModel, cleanEngineTitle(row.engine), rawModel)}<td class="bill-turns" data-label="轮次">${turns}</td>${cacheCell(row)}${tokenCell(parts)}<td class="bill-rate" data-label="$/M">${escapeHtml(rates)}</td><td class="bill-cost${known ? '' : ' is-unknown'}">${escapeHtml(costLabel(cost, known))}</td></tr>`;
    }).join('');
    const foot = normalized.length > 1
      ? `<tfoot><tr>${modelCell('合计', `${normalized.length} 个模型`)}<td class="bill-turns" data-label="轮次">${total.turns}</td>${cacheCell({input_tokens: total.fresh + total.cached, cached_tokens: total.cached})}${tokenCell([total.fresh, total.cached, total.output])}<td class="bill-rate"></td><td class="bill-cost">${escapeHtml(costLabel(total.cost, true))}${total.known ? '' : '<small>含未定价模型</small>'}</td></tr></tfoot>`
      : '';
    return `<div class="bill-scroll is-model-bill"><table class="bill-table"><thead><tr><th>模型</th><th>轮次</th><th>缓存率</th><th>Tokens<small>新增 / 缓存 / 输出</small></th><th>单价 $/M<small>新增 / 缓存 / 输出</small></th><th>小计</th></tr></thead><tbody>${body}</tbody>${foot}</table></div>`;
  }
  async function openContextBreakdownSheet() {
    let messages=state.messages;
    if(historyPage.before!=null || messages.some(message=>message.trace_deferred)){
      const epoch=navigation, path=historyPath();
      try {const data=await apiFetch(path+'?peek=1');if(epoch!==navigation || path!==historyPath())return;messages=mergeMeterDetail(data);}
      catch(err){showToast(err.message);return;}
    }
    const ctx=computeActiveContextStats(messages), groups=new Map(), subGroups=new Map();
    // 当前上下文仍按完整会话计算；账单计入 cancelled / interrupted 及有有效消耗的失败轮次，仅排除 0 消耗纯启动失败。
    const billMessages=messages.filter(m=>m.role==='assistant'&&!isExcludedFailedUsage(m));
    let billCost=0,billCostKnown=true,mainTotalTokens=0;
    let subTotalTokens=0,subRunCount=0,subTotalCost=0;
    const phases=Object.fromEntries(phaseKeys.map(key=>[key,{tokens:0,cost_usd:0,estimated:false}]));
    const turns=billMessages.map((m,index)=>{
      const sm=ensureStageMetrics(m),key=JSON.stringify([m.engine,m.model]);
      billCost+=sm.cost_usd;billCostKnown &&= sm.cost_known;
      mainTotalTokens+=positive(sm.total_tokens);
      for(const phase of phaseKeys){const total=phases[phase],part=sm.phases[phase];total.tokens+=part.tokens;total.cost_usd+=part.cost_usd;total.estimated ||= part.estimated;}
      if(!groups.has(key))groups.set(key,{engine:m.engine,model:m.model,pricing:sm.pricing,cost_known:true,turns:0,input_tokens:0,cached_tokens:0,output_tokens:0,cost_usd:0});
      const group=groups.get(key); group.turns++;group.cost_known &&= sm.cost_known;
      for(const field of ['input_tokens','cached_tokens','output_tokens','cost_usd'])group[field]+=sm[field];
      // 同步汇总本轮及全会话有效子代理消耗；有有效消耗的失败子代理照实计入，仅排除 0 消耗纯启动失败。
      let turnSubTokens=0,turnSubCount=0,turnSubCost=0;
      for(const run of Array.isArray(m.subagent_runs)?m.subagent_runs:[]){
        if(isExcludedFailedUsage(run))continue;
        const input=positive(run?.input_tokens),cached=Math.min(input,positive(run?.cached_tokens)),output=positive(run?.output_tokens);
        const tokens=Math.max(input+output,positive(run?.stage_metrics?.total_tokens));
        const cost=positive(run?.cost_usd),runKnown=run?.stage_metrics?.cost_known!==false;
        turnSubTokens+=tokens;turnSubCount++;turnSubCost+=cost;
        subTotalTokens+=tokens;subRunCount++;subTotalCost+=cost;
        const engine=run?.harness||run?.engine||'subagent',model=run?.model||'默认';
        const subKey=JSON.stringify([engine,model]);
        if(!subGroups.has(subKey))subGroups.set(subKey,{engine,model,cost_known:true,turns:0,input_tokens:0,cached_tokens:0,output_tokens:0,cost_usd:0});
        const subGroup=subGroups.get(subKey);
        subGroup.turns++;subGroup.cost_known &&= runKnown;
        subGroup.input_tokens+=input;subGroup.cached_tokens+=cached;subGroup.output_tokens+=output;subGroup.cost_usd+=cost;
      }
      return {no:index+1,time:fmtMsgTime(m.created_at),model:m.model||cleanEngineTitle(m.engine)||'默认',duration:m.duration_ms?fmtDuration(m.duration_ms):'',source:usageLabel(sm),phases:sm.phases,cost:sm.cost_usd,known:sm.cost_known,subTokens:turnSubTokens,subCount:turnSubCount,subCost:turnSubCost};
    });
    const hasSubRuns=subRunCount>0;
    const combinedBillCost=billCost+subTotalCost;
    const combinedBillCostKnown=billCostKnown||subTotalCost>0;
    const kpiRows=[
      ['当前上下文',ctx.activeUsed==null?'占用未知':fmtTokens(ctx.activeUsed)+(ctx.win.known?' / '+fmtWindowTokens(ctx.ctxLimit):'')+' · '+ctx.win.label,'',''],
      ['窗口占用比',ctx.pct==null?'未知':ctx.pct.toFixed(1)+'%','',''],
      ['本会话费用（参考费率估算）',costLabel(combinedBillCost,combinedBillCostKnown),
        subTotalCost>0?`主 ${costLabel(billCost,billCostKnown)} + 子 ≈ ${fmtUsd(subTotalCost)}`:'',
        subTotalCost>0?`主模型 ${costLabel(billCost,billCostKnown)} + 子代理 ≈ ${fmtUsd(subTotalCost)}`:''],
    ];
    const totalTokens=mainTotalTokens+subTotalTokens;
    // 会话账单汇总条与单条遥测统一使用主/子双色微胶囊，手机端可自然换行且层级分明。
    const splitBar=hasSubRuns
      ? `<div class="session-token-split-bar mono"><span class="tok-badge is-main"><b>主模型</b> ${fmtTokens(mainTotalTokens)} tok</span><span class="tok-badge is-sub"><b>子代理</b> ${fmtTokens(subTotalTokens)} tok · ${subRunCount} 次</span><span class="session-token-split-total">合计 ${fmtTokens(totalTokens)} tok${subTotalCost>0?` · 主 ${costLabel(billCost,billCostKnown)} + 子 ≈ ${fmtUsd(subTotalCost)}`:''}</span></div>`
      : mainTotalTokens>0?`<div class="session-token-split-bar mono">全会话累计 ${fmtTokens(mainTotalTokens)} tok（仅主模型）</div>`:'';
    const panel=(title,html)=>`<section class="chart-card"><h4>${title}</h4>${html}</section>`;
    const modelBillTitle=hasSubRuns?'按模型分类计费账单（主模型）':'按模型分类计费账单';
    const subModelBill=hasSubRuns?panel('子代理按模型计费账单',modelBill(subGroups.values())):'';
    openSheet('当前会话上下文与账单',`<div class="kpi-grid-3">${kpiRows.map(([label,value,sub,title])=>`<div class="kpi-box"${title?` title="${escapeHtml(title)}"`:''}><div class="kpi-label">${label}</div><div class="kpi-val is-compact mono">${value}</div>${sub?`<div class="kpi-sub">${escapeHtml(sub)}</div>`:''}</div>`).join('')}</div>${splitBar}<p class="quota-note">当前上下文优先按末步请求计算；下方为全会话累计消耗。</p>${panel('四阶段累计用量与费用',stageGrid(phases,billCostKnown))}${panel(modelBillTitle,modelBill(groups.values()))}${subModelBill}${panel('逐轮阶段明细',turnBill(turns))}`,true);
  }

  // Factory 官方目录快照，仅用于选模展示；普通版与快速版按完整 ID 分开。
  const factoryCatalogRates = new Map(Object.entries({
    "claude-fable-5.2": 3.2,
    "claude-fable-5.1": 4,
    "claude-fable-5": 4,
    "claude-opus-5-5": 1.6,
    "claude-opus-5-5-fast": 3.2,
    "claude-opus-5": 2,
    "claude-opus-5-fast": 4,
    "claude-opus-4-8": 2,
    "claude-opus-4-8-fast": 4,
    "claude-opus-4-7": 2,
    "claude-opus-4-6": 2,
    "claude-opus-4-5-20251101": 2,
    "claude-sonnet-5-5": 0.8,
    "claude-sonnet-5": 0.8,
    "claude-sonnet-4-6": 1.2,
    "claude-sonnet-4-5-20250929": 1.2,
    "claude-haiku-5-5": 0.04,
    "claude-haiku-4-5-20251001": 0.4,
    "gpt-6.2-astra": 3.2,
    "gpt-6.2-astra-fast": 6.4,
    "gpt-6.2-astra-ultrafast": 9.6,
    "gpt-6-astra": 4,
    "gpt-6.2-sol": 0.8,
    "gpt-6.2-sol-fast": 1.6,
    "gpt-6.2-sol-ultrafast": 2.4,
    "gpt-6.1-sol": 0.8,
    "gpt-6.1-sol-ultrafast": 4.8,
    "gpt-6-sol": 0.8,
    "gpt-6-sol-fast": 1.6,
    "gpt-5.6-sol": 2,
    "gpt-5.6-sol-fast": 4,
    "gpt-6-luna": 0.04,
    "gpt-6-luna-fast": 0.08,
    "gpt-5.6-luna": 0.08,
    "gpt-6.1-terra": 0.4,
    "gpt-5.6-terra": 0.8,
    "gpt-5.5": 2,
    "gpt-5.5-fast": 5,
    "gpt-5.5-pro": 12,
    "gpt-5.4": 1,
    "gpt-5.4-fast": 2,
    "gpt-5.4-mini": 0.3,
    "gpt-5.4-mini-fast": 0.6,
    "gpt-5.3-codex": 0.7,
    "gpt-5.3-codex-fast": 1.4,
    "gpt-5.2": 0.7,
    "gemini-4-neon": 0.84,
    "gemini-4-hydrogen": 0.6,
    "gemini-4-carbon": 1.6,
    "gemini-4-argon": 1.6,
    "gemini-3.1-pro-preview": 0.8,
    "gemini-3.8-flash": 0.3,
    "gemini-3.7-flash": 0.3,
    "gemini-3.6-flash": 0.6,
    "gemini-3.5-flash": 0.6,
    "gemini-3-flash-preview": 0.2,
    "grok-4.7": 0.8,
    "grok-4.6": 0.8,
    "grok-4.5": 0.8,
    "inkling": 0.4,
    "mistral-large-4": 0.544,
    "mistral-medium-3.5": 0.6,
    "glm-5.3-flash": 0.06,
    "glm-5.3": 0.56,
    "glm-5.2": 0.56,
    "glm-5.2-fast": 0.84,
    "kimi-k3.1-pro": 0.8,
    "kimi-k3": 1.2,
    "qwen3.8-max": 0.8,
    "nemotron-3.5-super": 0.08,
    "nemotron-3-ultra": 0.24,
    "deepseek-v4.1-flash-1017": 0.12,
    "deepseek-v4.1-flash": 0.12,
    "deepseek-v4-flash-0731": 0.176,
    "deepseek-v4-pro": 0.528,
    "minimax-m3.1-flash": 0.06,
    "minimax-m3": 0.12,
    "muse-spark-1.3": 0.5,
    "muse-spark-1.2": 0.5,
    "beam-1.0": 0.52,
    "minimax-m2.7": 0.12,
  }));

