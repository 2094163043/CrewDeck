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
  function renderUsageDeltaPill(daily, metric) {
    const text = usageDelta(daily, metric);
    const cls = text.includes('+') ? 'usage-delta-pill is-up' : text.includes('-') ? 'usage-delta-pill is-down' : 'usage-delta-pill';
    return `<span class="${cls}">${escapeHtml(text)}</span>`;
  }
  function dayCaption(day) {
    const [fresh,cached,output]=dayParts(day);
    return `${day.date ?? ''}：${fmtTokens(dayValue(day,'tokens'))} Tokens · 新增输入 ${fmtTokens(fresh)} · 缓存命中 ${fmtTokens(cached)} · 输出 ${fmtTokens(output)} · ${fmtUsd(positive(day.cost_usd))} · ${positive(day.turns)} 轮`;
  }
  const shortUsageDate = day => String(day.date ?? '').slice(-5);
  function selectedUsageIndex(daily) {
    // 未选择任何一天时返回 -1，表示当前展示周期汇总。
    if (!daily.length || !state.usageSelectedDate) return -1;
    const index = daily.findIndex(day => day.date === state.usageSelectedDate);
    if (index !== -1) return index;
    // 选中日期已不在当前时间窗口内：清空选择并回到汇总。
    state.usageSelectedDate = '';
    return -1;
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
    const daily = an?.daily || [], tot = an?.totals || {}, days = Number(an?.days || state.usageDays || 7);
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
  function trendMetrics(day, {isSummary = false, daily = [], totals = {}} = {}) {
    const current = day || usageTotalsAsDay(totals);
    const [fresh,cached,output] = dayParts(current);
    // 汇总态优先采用服务端缓存率，单日与悬停态统一按输入构成计算。
    const serverCachePct = Number(totals?.cache_hit_pct);
    const cachePct = isSummary && totals?.cache_hit_pct !== null && totals?.cache_hit_pct !== undefined && Number.isFinite(serverCachePct)
      ? Math.max(0, Math.min(100, serverCachePct))
      : (fresh + cached > 0 ? cached / (fresh + cached) * 100 : 0);
    const todayHtml = isSummary && totals?.today_tokens !== null && totals?.today_tokens !== undefined
      ? `<div class="trend-stat-sub">今日 ${fmtTokens(totals.today_tokens || 0)} ${renderUsageDeltaPill(daily, 'tokens')}</div>`
      : '';
    return `<div class="trend-stat trend-stat-tokens"><div class="trend-stat-top"><span>Tokens</span><strong>${fmtTokens(dayValue(current,'tokens'))}</strong></div>${todayHtml}<div class="trend-split">${[[cached,'命中',1],[fresh,'新增',0],[output,'输出',2]].map(([count,label,layer])=>`<span class="layer-${layer}">${label} ${fmtTokens(count)}</span>`).join('')}</div></div>
      <div class="trend-stat trend-stat-cache"><div class="trend-stat-top"><span>缓存命中率</span><strong>${cachePct.toFixed(1)}%</strong></div><div class="trend-stat-sub">命中 ${fmtTokens(cached)}</div></div>
      <div class="trend-stat trend-stat-cost"><div class="trend-stat-top"><span>等效费用</span><strong>${fmtUsd(dayValue(current,'cost'))}</strong></div><div class="trend-stat-sub">对话轮次 ${dayValue(current,'turns')}</div></div>`;
  }
  function renderTrendPanel(daily, totals, days = state.usageDays) {
    const selected = selectedUsageIndex(daily), isDay = selected >= 0;
    const badgeText = isDay ? `已选 ${shortUsageDate(daily[selected])}` : `${days}天汇总`;
    // 无趋势数据时仍用周期总计渲染统一概览，避免整组指标消失。
    const bodyHtml = `<div class="trend-metrics">${trendMetrics(isDay ? daily[selected] : usageTotalsAsDay(totals), {isSummary: !isDay, daily, totals})}</div>`;
    return `<div id="chartHoverLabel" class="usage-unified-overview">
      <div class="trend-panel-head"><div class="trend-panel-selection"><span class="trend-selected${isDay ? '' : ' is-summary'}" aria-live="polite">${escapeHtml(badgeText)}</span><span class="trend-preview" hidden></span><button type="button" class="trend-today" data-usage-clear-day ${isDay ? '' : 'hidden'}>返回汇总</button></div>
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
  function renderTrendBar(parts, total, tokenMax, i, x, width, radius, current) {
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
    return `${group}<defs><clipPath id="usage-bar-clip-${i}"><path d="${outline}"/></clipPath></defs>
      <g clip-path="url(#usage-bar-clip-${i})">${segments}</g></g>`;
  }

  function renderTrendSvg(daily) {
    const n = daily.length, selected = selectedUsageIndex(daily);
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
    const columns = coords.map(([x],i) => `<g class="trend-column${i===selected?' is-current':''}" data-trend-index="${i}">
      <rect class="trend-spot" ${spot(x)}/><line class="trend-crosshair" x1="${x}" x2="${x}" y1="${top}" y2="${bottom}"/></g>`).join('');
    const bars = parts.map((values,i) => renderTrendBar(values,totals[i],tokens.max,i,coords[i][0],barWidth,n<=7?5:2.5,i===selected)).join('');
    const curveD = n>1 ? trendMonotoneCurve(coords) : '';
    const curve = n>1 ? `${feePeak ? `<path class="trend-line-halo" d="${curveD}"/>` : ''}<path class="trend-line${feePeak ? '' : ' is-zero'}" d="${curveD}"/>` : '';
    const points = daily.map((day,i) => {
      const [x,y] = coords[i], locked = i===selected, markX = dates.get(i)??x;
      const date = escapeHtml(shortUsageDate(day));
      return `<g class="chart-pt${locked?' is-current is-locked':''}" data-trend-index="${i}" data-day-idx="${i}" tabindex="0" role="button" aria-pressed="${locked}" aria-label="${escapeHtml(dayCaption(day))}">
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
    const an = currentUsageAnalytics();
    const daily = an.daily || [], days = Number(an.days || state.usageDays || 7);
    const panel = card.querySelector('#chartHoverLabel');
    if (!panel || (!clear && index !== undefined && !daily[index])) return;
    let changed = false;
    if (clear) {
      // 主动清空选择，回到周期汇总。
      state.usageSelectedDate = '';
      changed = true;
    } else if (lock && index !== undefined) {
      // 再次点击同一天则取消选择；否则锁定为新的一天。
      state.usageSelectedDate = (toggle && state.usageSelectedDate === daily[index].date) ? '' : daily[index].date;
      changed = true;
    }
    const selected = selectedUsageIndex(daily);
    const active = changed ? selected : (index !== undefined ? index : selected);
    const isHovering = active >= 0 && active !== selected;
    card.querySelector('.usage-chart')?.classList.toggle('is-hovering', isHovering);
    const dates = changed && daily.length > 7 ? trendDates(daily.length, selected) : null;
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
      }
    }
    const badge = panel.querySelector('.trend-selected'), preview = panel.querySelector('.trend-preview');
    const selectedLabel = selected >= 0 ? `已选 ${shortUsageDate(daily[selected])}` : `${days}天汇总`;
    if (badge.textContent !== selectedLabel) badge.textContent = selectedLabel;
    badge.classList?.toggle?.('is-summary', selected < 0);
    preview.hidden = !isHovering;
    if (!preview.hidden) preview.textContent = `预览 ${shortUsageDate(daily[active])}`;
    const clearBtn = panel.querySelector('[data-usage-clear-day]');
    if (clearBtn) clearBtn.hidden = selected < 0;
    const totalsHint = panel.querySelector('.trend-totals');
    if (totalsHint) totalsHint.textContent = selected >= 0 ? '' : '点击日期柱查看单日';
    const metrics = panel.querySelector('.trend-metrics');
    if (metrics) {
      const previousMetrics = captureUsageNumbers(metrics);
      metrics.innerHTML = trendMetrics(active >= 0 ? daily[active] : usageTotalsAsDay(an.totals || {}), {isSummary: active < 0, daily, totals: an.totals || {}});
      metrics.hidden = false;
      syncUsageMotionNumbers(metrics, previousMetrics);
    }
    if (changed) {
      // 真正切换范围时原地刷新下方明细，避免整页重绘导致滚动跳动。
      const detailsEl = card.closest?.('#sheetBody')?.querySelector?.('#usageScopeDetails') || (typeof document !== 'undefined' ? document.getElementById?.('usageScopeDetails') : null);
      if (detailsEl) {
        const detailsState = captureUsageDetailsState(detailsEl);
        const updated = updateUsageRankingDom(detailsEl, an, state.usageCache?.by_model, an);
        if (!updated) detailsEl.innerHTML = renderUsageRankingCard(an, state.usageCache?.by_model, an);
        restoreUsageDetailsState(detailsEl, detailsState);
      }
      syncMotionSliders();
    }
  }
  function handleTrendEvent(event) {
    const card=event.target.closest('.usage-trend-card');
    if (!card) return;
    const point=event.target.closest('.chart-pt'), svg=event.target.closest('.usage-chart');
    const type=event.type;
    if (type==='pointerdown' && point && event.button===0) {
      // 点按不触发 SVG 键盘焦点，按 Tab 进入时仍保留焦点提示。
      event.preventDefault();
      const focused=document.activeElement;
      if (svg?.contains(focused)) focused.blur();
    } else if (type==='click' && event.target.closest('[data-usage-clear-day]')) {
      updateTrendSelection(card,{clear:true});
    } else if (type==='keydown' && event.key==='Escape' && state.usageSelectedDate) {
      event.preventDefault();
      updateTrendSelection(card,{clear:true});
    } else if (type==='mouseout') {
      if (svg && !event.relatedTarget?.closest?.('.chart-pt')) updateTrendSelection(card);
    } else if (point) {
      const index=Number(point.dataset.trendIndex);
      if (type==='mouseover' && !point.contains(event.relatedTarget)) updateTrendSelection(card,{index});
      if (type==='click' || (type==='keydown' && ['Enter',' '].includes(event.key))) {
        event.preventDefault();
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
  function usageRankTab() {
    return ['model', 'account'].includes(state.usageRankTab) ? state.usageRankTab : 'model';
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
    const totalByTab = { model: models.length, account: accounts.length };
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
            return `
            <div class="rank-row">
              <div class="rank-top">
                <span class="rank-name"><strong>${index + 1}. ${escapeHtml(row.model || '默认')}</strong>${engine ? ` <small>${escapeHtml(engine)}</small>` : ''}</span>
                <span class="rank-meta"><span class="rank-figures">${field === 'cost_usd'
                  ? `<b class="rank-lead">${fmtUsd(positive(row.cost_usd))}</b><span class="rank-sub">${fmtTokens(row.tokens)} Tokens · ${positive(row.turns ?? row.turn_count)} 轮</span>`
                  : `<b class="rank-lead">${fmtTokens(row.tokens)} Tokens</b><span class="rank-sub">${fmtUsd(positive(row.cost_usd))} · ${positive(row.turns ?? row.turn_count)} 轮</span>`}</span>${renderModelCachePill(row)}</span>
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
    } else {
      const rows = accounts.slice(0, visibleCount);
      bodyHtml = rows.length
        ? `<div class="usage-rank-accounts">${rows.map((row, index) => {
            const untracked = String(row?.account_id || '') === '__untracked__' || String(row?.account_name || '') === '__untracked__';
            const accountName = String(row.account_name || '').trim();
            const deletedAccount = !accountName || /^[a-f0-9]{32}$/i.test(accountName);
            const label = untracked ? '未归属历史' : deletedAccount ? '已删除账号' : accountName;
            const engine = String(cleanEngineTitle(row.engine || '') || '').trim();
            const total = positive(row.total_tokens);
            const calls = positive(row.calls);
            const modelRows = (Array.isArray(row.models) ? row.models.filter(Boolean) : [])
              .slice()
              .sort((a, b) => positive(b.total_tokens) - positive(a.total_tokens));
            const modelsHtml = modelRows.length
              ? modelRows.map(m => `<div class="usage-by-account-model-row"><span class="usage-by-account-model-name" title="${escapeHtml(String(m.model || '默认'))}">${escapeHtml(String(m.model || '默认'))}</span><span class="usage-by-account-model-fig">入 <b class="mono">${fmtTokens(m.input_tokens || 0)}</b></span><span class="usage-by-account-model-fig">缓存 <b class="mono">${fmtTokens(m.cached_tokens || 0)}</b></span><span class="usage-by-account-model-fig">出 <b class="mono">${fmtTokens(m.output_tokens || 0)}</b></span><span class="usage-by-account-model-fig is-total">总 <b class="mono">${fmtTokens(m.total_tokens || 0)}</b></span></div>`).join('')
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
            ${[['model', '按模型'], ['account', '按账号']].map(([id, label]) =>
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
    if (!['model', 'account'].includes(tab)) return;
    state.usageRankTab = tab;
    redrawUsageRanking();
  }
  function toggleUsageRankMore(tab) {
    if (!['model', 'account'].includes(tab)) return;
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

  function gatewayHealth(health = {}) {
    return [['正常', health.normal], ['限流', health.ratelimit], ['过载', health.overload],
      ['异常', health.error], ['实时 RPM', health.rpm]].map(([label, value]) =>
      `<span class="gw-chip">${label} ${gatewayNumber(value)}</span>`).join('');
  }

  const gatewayKeyStatus = key => key.off ? '已停用' : '已启用';
  function gatewayKeyLabel(key) {
    return [key.name, key.masked || '••••', gatewayKeyStatus(key)].join(' · ');
  }

  function gatewayDefaultProtocol(group) {
    return group?.platform?.toLowerCase() === 'anthropic' ? 'anthropic' : 'openai';
  }

  function renderGatewayDiscover() {
    const data = state.gatewayDiscover, mag = data?.magpie, sub = data?.sub2api;
    const generic = (Array.isArray(data?.generic) ? data.generic : []).filter(item => item && item.id);
    const plugin = data?.plugin_config || {};
    const keys = mag?.caller_keys || [], groups = sub?.groups || [];
    const md = state.gatewayMagpieDraft, sd = state.gatewaySubDraft;
    const selectedKey = keys.find(k => k.id === md.key_id) || keys[0];
    const group = groups.find(g => g.id === sd.group_id) || groups[0];
    const reuse = state.customProviders.filter(p => p.has_key && p.id !== officialId);
    const reusable = reuse.find(p => p.id === sd.reuse_provider_id);
    const panelOk = mag || sub ? !!(mag?.ok && sub?.ok) : null;
    const overall = data ? {ok: panelOk === null ? generic.every(item => item.ok) : !!(panelOk && generic.every(item => item.ok)),
      partial: !!(mag?.ok || sub?.ok || mag?.partial || sub?.partial || generic.some(item => item.ok))} : null;
    const err = g => g?.error ? `<p class="gw-notice">${escapeHtml(g.error)}</p>` : '';
    // Sub2API 入口优先展示插件配置里的实际地址，未配置时回退到原来的固定文案。
    const localEntry = plugin.sub2api_local_url || '127.0.0.1:8080/v1';
    const publicEntry = plugin.sub2api_public_url || 'https://api.example.com/v1';
    const protocolLabel = protocol => gatewayProtocols.find(([id]) => id === normalizeGatewayProtocol(protocol))?.[1] || 'OpenAI /v1';
    const genericCards = generic.map(item => `<article class="gw-block gw-generic-card">
        <div class="gw-heading"><h5>${escapeHtml(item.name || item.id)}</h5>${gatewayStatus({ok: item.ok})}</div>
        <p class="quota-note mono">${escapeHtml(item.url || '')}</p>
        <p class="quota-note">${gatewayNumber(item.model_count)} 个模型 · ${escapeHtml(protocolLabel(item.protocol))}${positive(item.imported_count) > 0 ? ` · 已导入 ${gatewayNumber(item.imported_count)} 个渠道` : ''}</p>
        ${item.error ? `<p class="gw-notice">${escapeHtml(item.error)}</p>` : ''}
        <button type="button" class="soft-btn is-sm" data-gw-import-local="${escapeHtml(item.id)}" ${state.gatewayBusy ? 'disabled' : ''}>一键导入</button>
      </article>`).join('');
    return `<div class="gw-heading"><h4>本机网关对接</h4>${gatewayStatus(overall)}
      <button type="button" class="soft-btn is-sm" data-gw-action="discover" ${state.gatewayBusy || state.gatewayDiscoverLoading ? 'disabled' : ''}>↻ 发现/刷新</button></div>
      <div class="gw-feedback" role="status">${escapeHtml(state.gatewayError || (state.gatewayBusy ? '正在处理…' : state.gatewayDiscoverLoading ? '正在发现网关…' : ''))}</div>
      ${data ? `<div class="gw-columns">
        <form class="gw-block" data-gw-form="magpie"><div class="gw-heading"><h5>Magpie</h5>${gatewayStatus(mag)}</div>
          <p class="quota-note">${gatewayNumber(mag?.model_count)} 个模型 · ${gatewayNumber(mag?.group_count)} 个分组</p>${err(mag)}
          ${keys.length ? gatewayChoices('调用密钥', 'key_id', keys.map(k => [k.id, gatewayKeyLabel(k)]), selectedKey.id) : '<p class="quota-note">暂无可导入的调用密钥</p>'}
          ${gatewayChoices('协议', 'protocol', gatewayProtocols, md.protocol)}
          <button class="solid-btn" ${!selectedKey || state.gatewayBusy ? 'disabled' : ''}>一键导入 Magpie</button></form>
        <form class="gw-block" data-gw-form="sub2api"><div class="gw-heading"><h5>Sub2API</h5>${gatewayStatus(sub)}</div>
          <div class="gw-chips">${gatewayHealth(sub?.health)}</div>${err(sub)}
          ${groups.length ? gatewayChoices('分组', 'group_id', groups.map(g => [g.id, `${g.name} · ${g.platform || '未知平台'} · ${g.status || '未知状态'} · ${gatewayNumber(g.rate_multiplier)}×`]), group.id) : '<p class="quota-note">暂无可导入的分组</p>'}
          ${gatewayChoices('入口', 'endpoint_mode', [['local', `本机直连 ${localEntry}`], ['public', `公网 ${publicEntry}`]], sd.endpoint_mode)}
          ${gatewayChoices('协议', 'protocol', gatewayProtocols, group && sd.group_id === group.id && sd.protocol || gatewayDefaultProtocol(group))}
          ${gatewayChoices('Key 来源', 'key_source', [['new', '输入新 Key'], ['reuse', '复用已有渠道']], sd.key_source)}
          <div data-gw-key="reuse" ${sd.key_source !== 'reuse' ? 'hidden' : ''}>${reuse.length ? gatewayChoices('复用渠道', 'reuse_provider_id', reuse.map(p => [p.id, p.name]), reusable?.id) : '<p class="quota-note">暂无带 Key 的自定义渠道</p>'}</div>
          <label data-gw-key="new" ${sd.key_source !== 'new' ? 'hidden' : ''}><span class="field-label">Sub2API Key</span><input name="api_key" type="password" class="clean-input" autocomplete="new-password" ${sd.key_source === 'new' ? 'required' : 'disabled'}></label>
          <button class="solid-btn" ${!group || state.gatewayBusy ? 'disabled' : ''}>一键导入 Sub2API</button></form>
      </div>` : ''}
      ${generic.length ? `<div class="gw-generic-list"><div class="gw-heading"><h5>通用本机网关</h5><small>${generic.length} 个已启用</small></div>
        <div class="gw-columns">${genericCards}</div></div>` : ''}`;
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
    const showSub = Boolean(sub) && (showAll || Number(sub.imported_count || 0) > 0 || hasImportedGatewayProvider('sub2api'));
    const showMag = Boolean(mag) && (showAll || Number(mag.imported_count || 0) > 0 || hasImportedGatewayProvider('magpie'));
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
      ? `<details class="gw-detail-fold"><summary>账号与窗口（${subUsers.length}）</summary><div class="gw-user-list">${userRows}</div></details>`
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

  function setGatewayDetailOpen(open) {
    const body = usageBody(), section = body?.querySelector('.gw-usage-section');
    if (!section || !state.usageCache?.gateways) return;
    state.gwDetailOpen = open;
    section.outerHTML = renderGatewayUsageCards(state.usageCache.gateways);
    const target = body.querySelector(open ? '[data-gw-detail-close]' : '[data-gw-detail-toggle]');
    target?.focus?.({preventScroll:true});
    target?.closest?.('.gw-detail-panel, .gw-usage-card')?.scrollIntoView?.({block:'nearest'});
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
    return limits.length ? limits.map(([key,label])=>`<span class="subtle-tag mono">${label} ${usageMoney(provider[key], budgetLimit)}</span>`).join('') : '<span class="subtle-tag">费用不限</span>';
  }
  function renderProviderRemoteQuota(rq) {
    // 未接入远端额度时保持原卡片结构完全不变。
    if (!rq) return '';
    if (!rq.ok) return `<div class="remote-quota-box is-error">远端实时额度暂不可用（${escapeHtml(rq.error || '查询失败')}）</div>`;
    const used = escapeHtml(rq.used_text ?? '—');
    const periodKey = String(rq.period_key || '').trim();
    const periodLabel = rq.period_label || ({total:'累计', all:'累计', daily:'每日', day:'每日', weekly:'每周', week:'每周', monthly:'每月', month:'每月', yearly:'每年', year:'每年'}[periodKey.toLowerCase()] || (periodKey ? '周期 ' + periodKey : ''));
    const period = periodLabel ? `<span class="remote-quota-tag">${escapeHtml(periodLabel)}</span>` : '';
    if (rq.unlimited) return `<div class="remote-quota-box"><div class="remote-quota-head"><span>远端实时额度</span><span class="remote-quota-tag">不限额</span></div><div class="remote-quota-unlimited">渠道已用 <strong class="mono">${used}</strong></div></div>`;
    const hasText = value => value !== null && value !== undefined && String(value).trim() !== '';
    const finiteNumber = value => hasText(value) && Number.isFinite(Number(value)) ? Number(value) : null;
    const remainingPct = finiteNumber(rq.remaining_pct);
    const usedPct = finiteNumber(rq.used_pct);
    const total = finiteNumber(rq.total);
    const available = finiteNumber(rq.remaining);
    const hasProgress = remainingPct !== null || usedPct !== null || (total !== null && total > 0 && available !== null);
    // 余额查询没有总额时只展示可用余额；mode=balance 即使误带总额也不画误导性满格条。
    const balanceOnly = String(rq.mode || '').trim().toLowerCase() === 'balance' || rq.balance_only === true
      || (!hasProgress && rq.total == null && (rq.remaining != null || hasText(rq.remaining_text)));
    if (balanceOnly) {
      return `<div class="remote-quota-box is-balance"><div class="remote-quota-head"><span>远端实时余额${period}</span></div>
        <div class="remote-quota-unlimited">可用余额 <strong class="mono">${escapeHtml(rq.remaining_text ?? '—')}</strong></div></div>`;
    }
    // 进度按剩余额度展示：剩余百分比优先，其次用已用百分比反推，最后才用剩余/总额。
    const rawRemaining = remainingPct !== null ? remainingPct
      : usedPct !== null ? 100 - usedPct
      : total !== null && total > 0 && available !== null ? available * 100 / total
      : null;
    // 没有可计算的百分比时降级为仅余额，绝不能默认画 100% 绿条。
    if (rawRemaining === null) {
      return `<div class="remote-quota-box is-balance"><div class="remote-quota-head"><span>远端实时余额${period}</span></div>
        <div class="remote-quota-unlimited">可用余额 <strong class="mono">${escapeHtml(rq.remaining_text ?? '—')}</strong></div></div>`;
    }
    const remaining = Math.max(0, Math.min(100, rawRemaining));
    const exhausted = remaining === 0;
    const display = Number(remaining.toFixed(1));
    const summary = exhausted ? '已耗尽' : `余 ${display}%`;
    const stateClass = exhausted ? ' is-exhausted' : (remaining < 20 ? ' is-warn' : '');
    return `<div class="remote-quota-box${stateClass}"><div class="remote-quota-head"><span>远端实时额度${period}</span><span class="remote-quota-remaining mono">${summary}</span></div>
      <div class="remote-quota-grid"><div><span>已用</span><strong class="mono">${used}</strong></div><div><span>总额</span><strong class="mono">${escapeHtml(rq.total_text ?? '—')}</strong></div><div><span>剩余</span><strong class="mono">${escapeHtml(rq.remaining_text ?? '—')}</strong></div></div>
      <div class="quota-bar-track${exhausted ? ' is-exhausted' : ''}" role="progressbar" aria-label="远端实时额度剩余比例" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${display}"${exhausted ? ' aria-valuetext="已耗尽"' : ''}><div class="quota-bar-fill${stateClass}" style="width:${display}%;"></div></div></div>`;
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
      const accountCount = (q.accounts_quotas || []).length;
      list.push({engine: q.engine, name: cleanEngineTitle(q.engine), accountCount});
      byProvider.set(pid, list);
      // 仅单账号挂载会被渠道卡完全聚合；多账号仍保留原生分组明细。
      if (!(accountCount > 1)) mergedEngines.add(q.engine);
    }
    return {byProvider, mergedEngines};
  }

  function renderProviderBudgetCard(p, mountedEngines = []) {
    const b=p.budget || p, pid=escapeHtml(p.id), editing=p.id===state.budgetEditingId;
    const eff = providerEffectiveRemoteQuota(p);
    const live = usageProviderSnapshot(p.id) || (p.remote_quota && typeof p.remote_quota === 'object' && Object.hasOwn(p.remote_quota, 'ok') ? p.remote_quota : null);
    const checking = Boolean(state.providerQuotaChecking?.[p.id]);
    const bars = ['daily','total'].map(scope=>{
      const limit=b[`${scope}_limit_usd`];
      if(!positive(limit))return '';
      const remaining=b[`${scope}_remaining_usd`], label=scope==='daily'?'每日限额':'累计限额';
      const left=remaining===0 || (b.exhausted && b.reason===scope) ? 0 : Math.max(0,100-positive(b[`${scope}_used_pct`]));
      const display=left>0 && left<0.1 ? '&lt;0.1' : Number(left.toFixed(1));
      const since = scope === 'total' && Number.isFinite(Number(b.total_limit_since)) && Number(b.total_limit_since) > 0 ? Number(b.total_limit_since) : null;
      const title = since === null ? `<span>${label} ${usageMoney(limit, budgetLimit)}</span>` : `<span class="budget-meter-title">${label} ${usageMoney(limit, budgetLimit)}<span class="budget-since-tag" title="累计限额起算时间（${escapeHtml(appTimezoneInfo().label)}）：${escapeHtml(formatBudgetSinceFull(since))}">自 ${escapeHtml(formatBudgetSinceShort(since))} 起</span></span>`;
      const summary = since === null ? `<span class="mono">余 ${usageMoney(remaining)} · ${display}%</span>` : `<span class="mono">已用 ${usageMoney(b.total_budget_cost_usd ?? b.total_cost_usd)} · 余 ${usageMoney(remaining)} · ${display}%</span>`;
      return `<div class="budget-meter"><div class="budget-meter-caption">${title}${summary}</div>
        <div class="quota-bar-track${left===0?' is-exhausted':''}" role="progressbar" aria-label="${label}剩余比例" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${left}"${left===0?' aria-valuetext="已耗尽"':''}><div class="quota-bar-fill${left>0 && left<20?' is-warn':''}" style="width:${left}%;"></div></div></div>`;
    }).join('');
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
    const mountPills = (mountedEngines || []).map(m => `<span class="channel-mount-pill">已挂：${escapeHtml(m.name)}</span>`).join('');
    const mountNames = (mountedEngines || []).map(m => escapeHtml(m.name)).filter(Boolean);
    const mountSummary = mountNames.length
      ? `已挂 ${mountNames.slice(0, 2).join('、')}${mountNames.length > 2 ? ` 等 ${mountNames.length} 项` : ''}`
      : '未挂载';
    const manageBtns = state.engineAccounts
      ? (mountedEngines || []).map(m => `<button type="button" class="soft-btn is-sm" data-manage-accounts="${escapeHtml(m.engine)}">${escapeHtml(m.name)} 账号</button>`).join('')
      : '';
    const foldHtml = `<details class="budget-local-details"><summary style="width:100%;justify-content:space-between;gap:8px;"><span>本地消耗与挂载明细</span><span class="budget-fold-summary" style="min-width:0;text-align:right;">${foldStats.join(' · ')} · ${mountSummary}</span></summary>
      ${mountPills ? `<div class="quota-detail-tags">${mountPills}</div>` : ''}
      <div class="budget-stats">${stats}</div>
      ${manageBtns ? `<div class="budget-detail-actions">${manageBtns}</div>` : ''}
    </details>`;
    let toggle = '费用不限 · 设置';
    if (positive(b.daily_limit_usd)) toggle = `日 ${usageMoney(b.daily_limit_usd, budgetLimit)} · 调整`;
    else if (positive(b.total_limit_usd)) toggle = `总 ${usageMoney(b.total_limit_usd, budgetLimit)} · 调整`;
    if (b.exhausted) toggle = '已达限额 · 调整';
    const checkBtn = (label) => `<button type="button" class="soft-btn is-sm is-ghost budget-card-action-btn budget-card-quota-action${checking ? ' is-querying' : ''}" style="min-width:5.75em;white-space:nowrap;" data-budget-action="check-quota" data-check-provider-quota="${pid}" ${checking ? 'disabled aria-busy="true"' : ''}>${checking ? '查询中…' : label}</button>`;
    // 尚未拉到远端实时余额时，左栏空态框内已提供「立即查余额 / 配置余额查询」按钮，头部不再重复放同功能按钮。
    const quotaBtn = live ? checkBtn('↻ 查余额') : '';
    const remotePanel = live
      ? renderProviderRemoteQuota(live)
      : eff.enabled
        ? `<div class="budget-remote-empty is-lite"><span>余额监控：${escapeHtml(eff.label || eff.preset)}${eff.auto ? '（自动识别）' : ''}</span>${checkBtn('立即查余额')}</div>`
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
    const body = usageBody(), section = body?.querySelector('.budget-section');
    if (!section) return false;
    const providers = state.usageCache?.custom_providers || state.customProviders;
    if (id && !providers.some(p => p.id === id && p.has_key)) return false;
    const previous = state.budgetEditingId;
    state.budgetEditingId = id;
    const detailsState = captureUsageDetailsState(section);
    section.outerHTML = renderProviderBudgets(providers);
    restoreUsageDetailsState(body.querySelector('.budget-section'), detailsState);
    const target = id ? body.querySelector('.budget-amount') :
      [...body.querySelectorAll('[data-budget-toggle]')].find(button => button.dataset.budgetToggle === previous);
    target?.focus({preventScroll:true});
    target?.closest('.budget-panel, .budget-card')?.scrollIntoView({block:'nearest'});
    return true;
  }
  async function openUsageBudget(id) {
    const loaded = openUsageSheet(false, 'quotas');
    if (id && !editProviderBudget(id)) {
      await loaded;
      if (!state.budgetEditingId && usageVisible()) editProviderBudget(id);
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
      if (section?.isConnected) {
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
      const tone = remPct <= 0 ? ' is-err' : (remPct < 20 ? ' is-warn' : ' is-ok');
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
                  ${official?'':source ? `<button type="button" class="soft-btn is-sm" data-gw-action="sync" data-provider="${pid}">↻ 同步</button>` : `<button type="button" class="soft-btn is-sm" data-fetch-saved="${pid}">↻ 拉取模型</button>`}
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
        default_exit: 'cloud_us', remote_quota_preset: 'openai_billing', hint: 'OpenAI 官方 API Key'});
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
      { id: 'direct', label: '默认直连' },
      { id: 'home_us', label: '美国家宽' },
      { id: 'cloud_us', label: '云出口 A' },
      { id: 'cloud_l3', label: '云出口 B' },
      { id: 'family_us', label: '家宽出口' }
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
    const urlHint = preset === 'custom' ? 'https://api.example.com/balance' :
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
          <input id="cpRqAuthHeaderInp" name="rq_auth_header" class="clean-input mono" placeholder="如 X-API-Key" value="${escapeHtml(config?.auth_header || '')}"></label>
        <label><span class="field-label">鉴权前缀</span>
          <input id="cpRqAuthPrefixInp" name="rq_auth_prefix" class="clean-input mono" placeholder="Bearer " value="${escapeHtml(prefix)}"></label>
        <label><span class="field-label">币种</span>
          <input id="cpRqCurrencyInp" name="rq_currency" class="clean-input mono" placeholder="如 USD / CNY" value="${escapeHtml(config?.currency || '')}"></label>
        <label><span class="field-label">数值倍率</span>
          <input id="cpRqScaleInp" name="rq_scale" class="clean-input mono" type="number" inputmode="decimal" min="0" step="any" placeholder="1" value="${escapeHtml(String(scale))}"></label>
      </div>
      ${preset === 'custom' ? `<div class="form-grid-2 remote-quota-mapping">
        ${mappingInput('cpRqTotalPathInp', 'rq_total_path', '总额字段路径', 'total_path', 'data.total')}
        ${mappingInput('cpRqUsedPathInp', 'rq_used_path', '已用字段路径', 'used_path', 'data.used')}
        ${mappingInput('cpRqRemainingPathInp', 'rq_remaining_path', '剩余字段路径', 'remaining_path', 'data.balance')}
        ${mappingInput('cpRqUnlimitedPathInp', 'rq_unlimited_path', '不限额字段路径', 'unlimited_path', 'data.unlimited')}
        ${mappingInput('cpRqCurrencyPathInp', 'rq_currency_path', '币种字段路径', 'currency_path', 'data.currency')}
        ${mappingInput('cpRqPeriodPathInp', 'rq_period_path', '周期字段路径', 'period_path', 'data.period')}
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
      if (details?.matches?.('#remoteQuotaDetails')) state.remoteQuotaDetailsOpen = Boolean(details.open);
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
            <input id="cpKeyInp" class="clean-input mono" type="password" autocomplete="new-password" placeholder="sk-…" value="${escapeHtml(d.api_key)}" ${official ? '' : 'required'}></label>
          <div><span class="field-label">默认出口线路</span><div class="effort-pills">${exitPills}</div></div>
          ${limits}
          ${remoteConfig}
          ${renderProviderMountFields(protocol,d)}
          <div class="quota-actions"><button type="submit" class="solid-btn">${d.mount_pending?'重试挂载':'保存并同步模型'}</button></div>
          <div class="quota-note" role="status" id="officialKeyStatus">${escapeHtml(d.mount_status||'')}</div>` : `
        <div class="form-grid-2">
          <div>
            <label class="field-label">渠道名称</label>
            <input id="cpNameInp" class="clean-input" placeholder="如：DeepSeek / OpenRouter / 自建中转" value="${escapeHtml(d.name)}" required />
          </div>
          <div>
            <label class="field-label">Base URL（自动兼容末尾有无 /v1）</label>
            <input id="cpUrlInp" class="clean-input mono" placeholder="https://api.example.com/v1" value="${escapeHtml(d.base_url)}" required />
          </div>
        </div>
        <div>
          <label class="field-label">API Key${d.id ? '（留空则保持原已存密钥不变）' : ''}</label>
          <div style="display:flex;gap:8px;">
            <input id="cpKeyInp" type="password" class="clean-input mono" placeholder="${d.id ? '已加密保存，如需更换请输入新 Key' : 'sk-...'}" value="${escapeHtml(d.api_key)}" ${d.id ? '' : 'required'} />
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

  // 压缩刷新时间为相对时长优先的短文案，完整原文仍放入 title。
  function compactQuotaResetText(win, credits) {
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
      const tone = used >= 85 ? 'is-err' : (used >= 60 ? 'is-warn' : 'is-ok');
      const clock = compactQuotaResetText(w, credits);
      const rightTxt = w.value_text
        ? `<span title="${escapeHtml(`剩余 ${rem}% · 已用 ${usedStr}%`)}">${escapeHtml(w.value_text)}</span>`
        : `<span class="mono" title="${escapeHtml(`剩余 ${rem}% · 已用 ${usedStr}%`)}">余 ${rem}%</span>`;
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
      const name = mb.model || '未识别模型';
      const pr = mb.pricing;
      const rateTxt = pr?.pricing_known ? `$${pr.in_per_1m}/$${pr.cache_per_1m}/$${pr.out_per_1m}` : '未登记单价';
      const costTxt = mb.cost_known ? fmtUsd(mb.cost_usd || 0) : '未计价';
      const eqTxt = mb.est_limit_tokens ? ` · <span style="white-space:nowrap">单模上限</span> ≈ ${fmtForecastTokens(mb.est_limit_tokens)}` : '';
      return `<div class="forecast-model-row"><span class="forecast-model-name">${escapeHtml(name)} <small>(${escapeHtml(rateTxt)})</small></span><span>${fmtForecastTokens(mb.tokens || 0)} / ${escapeHtml(costTxt)}${eqTxt}</span></div>`;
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
            const remText = remPct == null ? '—' : `${remPct}%`;
            return `<div class="forecast-inline-row"><span>${escapeHtml(label)}：${pctText} · 剩余 ${remText}${resetTxt ? ` · ${escapeHtml(resetTxt)}` : ''} · ${exhausted ? '已耗尽（等待重置恢复）' : '耗尽预测：当前周期内仍可用'}</span><span class="forecast-inline-est">周期额度</span></div>`;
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
          // 有单价拆解时紧随预测行提供轻量折叠，避免撑高卡片。
          const modelDetails = Array.isArray(r.model_breakdown) && r.model_breakdown.length > 0
            ? `<details class="quota-forecast-details"><summary>单价拆解</summary>${renderForecastModels(r)}</details>`
            : '';
          return `<div class="forecast-inline-row"><span>${escapeHtml(prefix)}：${usedTxt}</span><span class="forecast-inline-est">预测上限 <strong>≈ ${fmtForecastTokens(r.est_limit_tokens)}</strong> (${escapeHtml(fmtForecastUsd(r.est_limit_cost_usd, r.cost_known))})</span></div>${modelDetails}`;
        }).join('')}
      </div>
    `;
  }
  // 同源归档各窗口统计，外部整体重设 usageCache 时不会读到全局旧缓存。
  function mergeUsageAnalyticsByDays(prevCache, nextData) {
    if (!nextData || typeof nextData !== 'object') return;
    const map = {};
    for (const item of Object.values(isCurrentUsageCacheSnapshot(prevCache) ? prevCache.analytics_by_days || {} : {})) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const key = String(Number(item.days));
        if (Number(item.days) > 0) map[key] = item;
      }
    }
    const previousAnalytics = isCurrentUsageCacheSnapshot(prevCache) ? prevCache.analytics || prevCache.usage : null;
    for (const item of [previousAnalytics, nextData?.analytics || nextData?.usage]) {
      const days = Number(item?.days);
      if (days > 0) map[String(days)] = item;
    }
    if (Object.keys(map).length) nextData.analytics_by_days = map;
  }

  // 汇总每日明细并补算前端排行所需的份额和平均耗时。
  function deriveUsageBreakdown(daily, field, key) {
    const rows = new Map();
    const numericFields = ['tokens', 'total_tokens', 'input_tokens', 'cached_tokens', 'output_tokens', 'cost_usd', 'turns', 'turn_count', 'duration_ms'];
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
          if (Number.isFinite(Number(item[name]))) row[name] = positive(row[name]) + positive(item[name]);
        }
        row._weighted_ms = (row._weighted_ms || 0) + positive(item.avg_ms) * positive(item.turns ?? item.turn_count);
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

  // 命中同档快照；仅有更宽窗口时按天精确派生，避免等待网络。
  function resolveCachedUsageAnalytics(cache, targetDays) {
    if (!cache || typeof cache !== 'object') return {hit: null, exact: false};
    const currentAnalytics = cache.analytics || cache.usage;
    if (Number(currentAnalytics?.days) === targetDays) return {hit: currentAnalytics, exact: true};
    const key = String(targetDays);
    const archived = cache.analytics_by_days?.[key];
    if (archived && typeof archived === 'object' && !Array.isArray(archived)) return {hit: archived, exact: true};
    const wider = [cache.analytics || cache.usage, ...Object.values(cache.analytics_by_days || {})].find(item =>
      Number(item?.days) > targetDays && Array.isArray(item?.daily) && item.daily.length >= targetDays);
    if (!wider) return {hit: null, exact: false};
    const daily = wider.daily.slice(-targetDays);
    const sum = field => daily.reduce((total, day) => total + positive(day?.[field]), 0);
    const totals = {
      turns: sum('turns'),
      today_tokens: daily.at(-1)?.tokens || 0,
      total_tokens: sum('tokens'),
      input_tokens: sum('input_tokens'),
      cached_tokens: sum('cached_tokens'),
      output_tokens: sum('output_tokens'),
      cost_usd: Number(sum('cost_usd').toFixed(6)),
      cache_hit_pct: sum('input_tokens') ? Number((sum('cached_tokens') * 100 / sum('input_tokens')).toFixed(1)) : 0,
    };
    return {hit: {
      days: targetDays, totals, daily,
      by_engine: deriveUsageBreakdown(daily, 'by_engine', 'engine'),
      by_model: deriveUsageBreakdown(daily, 'by_model', 'model'),
      all_time_by_engine: wider.all_time_by_engine,
    }, exact: false};
  }

  let usageDaysAbort = null;
  let usageDaysSwitch = null;
  let usageDaysPrefetchAbort = null;
  let usageDaysPrefetchTimer = null;

  // 后台低优先级补齐另一档统计；只写 analytics_by_days，不抢占当前展示窗口。
  async function prefetchUsageAnalyticsDays(days) {
    const targetDays = Number(days) === 30 ? 30 : 7;
    if (!state.usageCache || targetDays === state.usageDays) return false;
    if (resolveCachedUsageAnalytics(state.usageCache, targetDays).exact) return true;
    usageDaysPrefetchAbort?.abort();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    usageDaysPrefetchAbort = controller;
    const identity = usageIdentity;
    try {
      const res = await apiFetch(`/api/usage/summary?days=${targetDays}&analytics_only=1`, {
        silent: true, signal: controller?.signal, timeoutMs: 15000,
        timeoutMessage: '用量统计预取超时',
      });
      const analytics = res?.analytics || res?.usage;
      if (identity !== usageIdentity || !state.usageCache
        || Number(res?.days ?? analytics?.days) !== targetDays
        || Number(analytics?.days) !== targetDays) return false;
      state.usageCache = archiveUsageAnalytics(state.usageCache, analytics);
      persistUsageSnapshot();
      return true;
    } catch (_) {
      return false;
    } finally {
      if (usageDaysPrefetchAbort === controller) usageDaysPrefetchAbort = null;
    }
  }

  function scheduleUsageDaysPrefetch(currentDays = state.usageDays, delay = 200) {
    const targetDays = Number(currentDays) === 30 ? 7 : 30;
    if (!state.usageCache || resolveCachedUsageAnalytics(state.usageCache, targetDays).exact) return;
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
    // 新切换立即使旧统计请求失效；WS 汇总也会因 usageReqSeq 改变而放弃旧结果。
    usageDaysAbort?.abort();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    usageDaysAbort = controller;
    const seq = ++state.usageReqSeq, previous = state.usageDays;
    const previousCache = state.usageCache;
    const prevAnalytics = currentUsageAnalytics(previousCache);
    // 请求前保存日期锁，异步响应返回时恢复仍属于目标窗口的选择。
    const desiredSelectedDate = state.usageSelectedDate;
    state.usageDays = targetDays;
    const {hit: cachedAnalytics, exact} = resolveCachedUsageAnalytics(state.usageCache, targetDays);
    let optimisticSig = '';
    if (cachedAnalytics && state.usageCache) {
      const nextCache = withUsageAnalytics(state.usageCache, cachedAnalytics, targetDays);
      if (!nextCache) return;
      state.usageCache = nextCache;
      optimisticSig = exact ? usageAnalyticsSignature(cachedAnalytics) : '';
      // 命中缓存：按钮、徽标、KPI、SVG 与排行在同一次同步提交中原子更新。
      redrawUsageAnalyticsPane();
      if (!exact) syncUsageDaysControlsDom(targetDays, true);
    } else {
      // 冷窗口也必须在首个 await 前反馈按钮状态，不伪造旧窗口统计。
      syncUsageDaysControlsDom(targetDays, true);
    }
    const flight = {days: targetDays, promise: null};
    usageDaysSwitch = flight;
    flight.promise = (async () => {
      try {
        const res = await apiFetch(`/api/usage/summary?days=${targetDays}&analytics_only=1`, {
          silent: true, signal: controller?.signal, timeoutMs: 15000,
          timeoutMessage: '用量统计切换超时，请重试',
        });
        if (seq !== state.usageReqSeq || state.usageDays !== targetDays) return false;
        const nextAnalytics = res?.analytics || res?.usage;
        if (Number(res?.days ?? nextAnalytics?.days) !== targetDays
          || Number(nextAnalytics?.days) !== targetDays || !state.usageCache) return false;
        let restoredDate = false;
        if (desiredSelectedDate && !state.usageSelectedDate && Array.isArray(nextAnalytics.daily)
          && nextAnalytics.daily.some(d => d?.date === desiredSelectedDate)) {
          state.usageSelectedDate = desiredSelectedDate;
          restoredDate = true;
        }
        // 轻量响应只合并统计字段，保留原缓存中的配额、渠道、出口与网关数据。
        const nextCache = withUsageAnalytics(state.usageCache, nextAnalytics, targetDays);
        if (!nextCache) return false;
        state.usageCache = nextCache;
        persistUsageSnapshot();
        const paneMounted = typeof window !== 'undefined' && Boolean(window.HTMLElement && usageBody()?.querySelector?.('#usageAnalyticsPane') instanceof window.HTMLElement);
        if (paneMounted && optimisticSig && !restoredDate && optimisticSig === usageAnalyticsSignature(nextAnalytics)) {
          // 缓存窗口的后台统计未变化时只更新控件，保留鼠标悬浮态并避免重建 SVG。
          syncUsageDaysControlsDom(targetDays, false);
        } else {
          redrawUsageAnalyticsPane();
        }
        return true;
      } catch (error) {
        if (seq === state.usageReqSeq && state.usageDays === targetDays) {
          const base = state.usageCache || previousCache;
          if (base && prevAnalytics && typeof prevAnalytics === 'object') {
            state.usageCache = withUsageAnalytics(base, prevAnalytics, previous) || previousCache;
          }
          state.usageDays = previous;
          if (desiredSelectedDate && !state.usageSelectedDate) state.usageSelectedDate = desiredSelectedDate;
          redrawUsageAnalyticsPane();
          syncUsageDaysControlsDom(previous, false);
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
    const button = target.closest('[data-usage-rank-tab],[data-usage-rank-more],[data-usage-metric],[data-usage-engine-filter],[data-load-acct-quotas],[data-usage-switch-acct],[data-acct-toggle],[data-acct-expand-all],[data-acct-show-more]');
    if (!button) return false;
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
          const data = await apiFetch(`/api/engine-accounts/${encodeURIComponent(eng)}/switch`, {
            method: "POST",
            body: JSON.stringify({ account: acctId, main_engine: state.selectedEngine || "" }),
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
    if (!card.logged_in || card.gateway_binding || ['pi','openclaw'].includes(card.engine)) return '';
    if (card.stale || (!card.windows?.length && card.credits_total == null && card.credits == null))
      return card.note || '未取得有效额度';
    return '';
  }

  function quotaRefreshIconSvg() {
    return '<svg class="usage-refresh-ico" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M13.5 6.5A5.5 5.5 0 1 0 13 11"/><path d="M13.5 2.5v4h-4"/></svg>';
  }

  function applyQuotaRefreshButtonContent(btn, label, busy) {
    if (busy) btn.textContent = '刷新中…';
    else if (/^↻\s*刷新/.test(String(label || '')) && typeof btn.querySelector === 'function' && 'innerHTML' in btn) {
      btn.innerHTML = quotaRefreshIconSvg() + escapeHtml(String(label).replace(/^↻\s*/, ''));
    } else btn.textContent = String(label || '');
  }
  if (typeof window !== 'undefined') window.applyQuotaRefreshButtonContent = applyQuotaRefreshButtonContent;

  function accountQuotaButton(engine, label, management = false) {
    const busy = state.acctQuotaLoading[engine]?.force;
    const attr = management ? 'data-account-action="refresh-quotas"' : `data-load-acct-quotas="${escapeHtml(engine)}"`;
    const refreshLabel = /^↻\s*刷新/.test(label);
    const content = busy ? '刷新中…' : (refreshLabel ? quotaRefreshIconSvg() + escapeHtml(String(label).replace(/^↻\s*/, '')) : escapeHtml(label));
    return `<button type="button" class="soft-btn is-sm is-ghost${busy ? ' is-busy' : ''}" ${attr} data-quota-label="${escapeHtml(label)}"${busy ? ' disabled aria-busy="true"' : ''}>${content}</button>`;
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

  // 多账号列表：六号以内始终直接平铺，仅超过六个账号时才收进底部展开按钮。
  const MULTI_ACCT_VISIBLE_LIMIT = 6;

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
      const group = String(w.label || '').replace(/(?:^|\s)(?:5h|weekly)$/i, '').trim();
      return { ...w, label: group ? `${group} · ${title}` : title };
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
      const tone = used >= 85 ? 'is-err' : (used >= 60 ? 'is-warn' : 'is-ok');
      const label = w.label || w.window || '额度';
      const short = shortQuotaWindowLabel(engine, w, { stripGroupPrefix });
      return `<span class="multi-acct-win-pill mono ${tone}" title="${escapeHtml(`${label} · 剩余 ${remStr}%（已用 ${usedStr}%）`)}"><em>${escapeHtml(short)}</em><b>${remStr}%</b></span>`;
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
      const tone = !hasPct ? '' : (usedPct >= 85 ? 'is-err' : (usedPct >= 60 ? 'is-warn' : 'is-ok'));
      const remPct = hasPct ? Math.max(0, 100 - usedPct) : null;
      const remainTxt = nums.remain != null ? fmtCompactCredit(nums.remain) : (nums.total != null && nums.used != null ? fmtCompactCredit(Math.max(0, nums.total - nums.used)) : '—');
      const totalTxt = nums.total != null ? fmtCompactCredit(nums.total) : '';
      const usedTxt = nums.used != null ? fmtCompactCredit(nums.used) : '—';
      const resetSource = (Array.isArray(acct.windows) && acct.windows.find(w => w && (w.kind === 'free_quota' || w.reset_at_iso || w.reset_at))) || acct;
      const hasReset = quotaTimestamp(resetSource.reset_at) != null || quotaTimestamp(resetSource.reset_at_iso) != null || Boolean(resetSource.reset_text);
      const resetTxt = hasReset ? fmtResetTime(resetSource, false) : '';
      const pctTxt = hasPct ? ` · 已用 ${usedTxt} (${usedPct.toFixed(0)}%)` : (nums.used != null ? ` · 已用 ${usedTxt}（占比未知）` : '');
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
      const tone = usedPct >= 85 ? 'is-err' : (usedPct >= 60 ? 'is-warn' : 'is-ok');
      const remPct = Math.max(0, 100 - usedPct);
      const nearestMs = nearestCreditExpiryMs(acct);
      const nearestTxt = nearestMs !== null ? ` · 最近到期 ${fmtShortCreditExpiry(nearestMs)}` : '';
      const title = `可用 ${availTxt} 积分${capTxt ? ` / 总额 ${capTxt}` : ''} · 已用 ${usedPct.toFixed(0)}%${nearestTxt}`;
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
      const tone = used >= 85 ? 'is-err' : (used >= 60 ? 'is-warn' : 'is-ok');
      const label = w.label || w.window || '额度';
      return `<span class="multi-acct-win-pill mono ${tone}" title="${escapeHtml(`${label} · 剩余 ${remStr}%（已用 ${usedStr}%）`)}"><em>${escapeHtml(shortQuotaWindowLabel(engine, w))}</em><b>${remStr}%</b></span>`;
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
    const visible = showAll ? list : list.slice(0, MULTI_ACCT_VISIBLE_LIMIT);
    if (visible.length < 2) return '';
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
    // 展开态按引擎记忆；六号以内直接全览，更多账号默认只展示前六个。
    state.usageExpandedAccts ||= {};
    state.usageShowAllAccts ||= {};
    const showAll = Boolean(state.usageShowAllAccts[q.engine]);
    const folded = list.length > MULTI_ACCT_VISIBLE_LIMIT;
    // 主审子做时提前解析子代理在用账号，供折叠保留与行内标识复用。
    const activeAcct = list.find(a => a.is_active);
    const subagentAcct = resolveUsageSubagentAccount(q.engine, list);
    const subagentOnlyId = (subagentAcct && subagentAcct.account_id !== activeAcct?.account_id) ? subagentAcct.account_id : '';
    let visible = list;
    let hiddenCount = 0;
    if (folded && !showAll) {
      visible = list.slice(0, MULTI_ACCT_VISIBLE_LIMIT);
      hiddenCount = list.length - visible.length;
    }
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
      const issueText = issue || (acct.rate_limited ? '429 限流中' : '');
      const issueDot = issueText
        ? `<span class="multi-acct-issue-dot" title="${escapeHtml(issueText)}" aria-label="额度异常"></span>`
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
      const rateLimitedTag = acct.rate_limited ? '<span class="subtle-tag is-warn acct-rate-limited">429 限流中</span>' : '';
      const cooldownHtml = renderCooldownBadges(acct.cooldowns);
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
      moreBtn = showAll
        ? `<button type="button" class="soft-btn is-sm multi-acct-more-btn" data-acct-show-more="${escapeHtml(q.engine)}" data-show-next="0">收起其余账号 ▴</button>`
        : `<button type="button" class="soft-btn is-sm multi-acct-more-btn" data-acct-show-more="${escapeHtml(q.engine)}" data-show-next="1">展开其余 ${hiddenCount} 个账号（共 ${list.length} 个） ▾</button>`;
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
    const items = cooldowns.filter(Boolean).map((cd) => {
      const label = cd.is_429 === false ? '冷却中' : '429 限流';
      const model = String(cd.model || '未知模型');
      const untilCn = String(cd.until_cn || cd.until_iso || '').trim();
      const remain = cooldownRemainingText(cd);
      const reason = String(cd.reason || '').trim();
      const title = [reason, untilCn ? `重置 ${untilCn}` : '', remain].filter(Boolean).join(' · ');
      return `<span class="acct-cooldown-badge" title="${escapeHtml(title || label)}"><b>${escapeHtml(label)}</b><span class="acct-cooldown-model">${escapeHtml(model)}</span>${untilCn ? `<span class="acct-cooldown-reset">重置 ${escapeHtml(shortCooldownUntil(untilCn))}</span>` : ''}${remain ? `<span class="acct-cooldown-remain mono">${escapeHtml(remain)}</span>` : ''}</span>`;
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
    const chip = (m) => `<span class="acct-token-chip" title="${escapeHtml(accountModelUsageTitle(m))}"><span class="acct-token-model">${escapeHtml(String(m.model || '默认'))}</span><b class="mono">${fmtTokens(m.total_tokens || 0)}</b></span>`;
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
  function quotaQueryButton(quota, account = '', withLegacyId = false) {
    const engine = escapeHtml(quota.engine || '');
    const accountId = escapeHtml(account || '');
    const busy = isEngineQuotaQuerying(quota.engine, account);
    const legacyId = withLegacyId && quota.engine === 'agy' ? ' id="agyQueryQuotaBtn"' : '';
    return `<button type="button" class="soft-btn is-sm is-ghost"${legacyId} data-quota-query="${engine}" data-quota-account="${accountId}"${busy ? ' disabled aria-busy="true"' : ''}>${busy ? '查询中…' : '查询配额'}</button>`;
  }

  function renderQuotaCard(q) {
    const iconSvg = iconForEngine(q.engine);
    const cooldownHtml = renderCooldownBadges(q.cooldowns);
    const tokenUsageHtml = renderAccountTokenUsage(q.token_usage);
    const rateLimitedTag = q.rate_limited ? '<span class="subtle-tag is-warn acct-rate-limited">429 限流中</span>' : '';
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
      return `<div class="quota-fold-row"><details class="quota-details"><summary style="width:100%;justify-content:space-between;gap:8px;"><span>更多明细</span><span class="quota-fold-summary" style="min-width:0;text-align:right;">${escapeHtml(foldMetrics.join(' · '))}</span></summary><div class="quota-details-body">${content}</div></details>${quickClaim}</div>`;
    };

    // 多账号列表解析放在分支前，单账号场景仍走原有完整渲染。
    const multi = resolveMultiAccountList(q);

    // 积分制/周期额度通用卡片：WorkBuddy 国内与国际各自独立一张卡，也复用即时查额能力。
    if (q.display_mode === 'credits' || q.display_mode === 'free_quota' || uiWorkbuddyFamily(q.engine)) {
      const ptyEngine = escapeHtml(q.engine || 'workbuddy');
      const actionBtn = canLiveQueryQuota(q)
        ? quotaQueryButton(q, q.active_account_id || '', false)
        : (q.logged_in
          ? `<button type="button" class="soft-btn is-sm" data-pty-usage="${ptyEngine}">打开终端</button>`
          : `<button type="button" class="soft-btn is-sm" data-login-engine="${ptyEngine}">一键登录</button>`);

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
            <div class="quota-actions">${actionBtn}</div>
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
      if (q.logged_in && canLiveQueryQuota(q)) {
        primaryAction = quotaQueryButton(q, q.active_account_id || '', true);
      } else if (!q.logged_in) {
        primaryAction = `<button type="button" class="soft-btn is-sm" data-login-engine="agy">一键登录</button>`;
      }
    } else if (canLiveQueryQuota(q)) {
      primaryAction = quotaQueryButton(q, q.active_account_id || '', false);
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
          <div class="quota-actions">${primaryAction}</div>
        </div>
        ${staleNote}
        ${cooldownHtml}
        ${winHtml}
        ${renderFold(detailParts)}
      </div>
    `;
  }

  let usageFeedback = null;

  let agyQuery = null; // 兼容旧代码读取 AGY 加载态，新请求统一由下方 Map 管理。
  const engineQuotaQueryFlights = new Map();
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
  let usageSummaryCheckedAt = 0;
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
    btn.disabled = busy;
    btn.setAttribute('aria-live', 'polite');
    if (busy) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
    if (btn.innerHTML !== label) btn.innerHTML = label;
  }

  function redrawUsageView() {
    const body = usageBody();
    if (!body) return;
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
  }

  // 仅更新消耗统计区域，保留顶部页签栏与两个分段控件的 DOM 节点。
  function redrawUsageAnalyticsPane() {
    const body = usageBody();
    if (!body) return;
    if (state.usageTab !== 'analytics' || !state.usageCache) { redrawUsageView(); return; }
    const pane = body.querySelector?.('#usageAnalyticsPane');
    if (!pane) { redrawUsageView(); return; }
    const isRealDom = typeof window !== 'undefined' && typeof document !== 'undefined' &&
      Boolean(window.HTMLElement && pane instanceof window.HTMLElement && pane.ownerDocument === document);
    const prevScrollTop = typeof body.scrollTop === 'number' && body.scrollTop > 0 ? body.scrollTop : 0;
    const detailsState = captureUsageDetailsState(pane);
    const previousNumbers = captureUsageNumbers(pane);
    const trendBody = pane.querySelector?.('.usage-trend-body');
    const details = pane.querySelector?.('#usageScopeDetails');
    const rankingBody = details?.querySelector?.('.usage-ranking-body');
    if (isRealDom && trendBody && details && rankingBody) {
      const an = currentUsageAnalytics(state.usageCache);
      trendBody.innerHTML = `${renderTrendPanel(an.daily || [], an.totals || {}, Number(an.days || state.usageDays || 7))}${renderTrendSvg(an.daily || [])}`;
      syncUsageDaysControlsDom(state.usageDays, false);
      updateUsageRankingDom(details, an, state.usageCache.by_model, an);
    } else {
      // 首次渲染或非真实 DOM 环境没有可保活的骨架，保留整区渲染兜底。
      pane.innerHTML = renderUsageAnalyticsPane(state.usageCache);
    }
    restoreUsageDetailsState(pane, detailsState);
    syncUsageMotionNumbers(pane, previousNumbers);
    syncMotionSliders();
    if (prevScrollTop > 0) body.scrollTop = prevScrollTop;
  }

  // 提取轻量统计特征，用于识别后台 SWR 的无变化响应。
  function usageAnalyticsSignature(an) {
    if (!an || typeof an !== 'object') return '';
    const last = Array.isArray(an.daily) ? an.daily.at(-1) : null;
    return JSON.stringify([Number(an.days || 0), an.totals || null, Array.isArray(an.daily) ? an.daily.length : 0, last?.date || '', last?.tokens || 0, last?.cost_usd || 0, Array.isArray(an.by_model) ? an.by_model.length : 0]);
  }

  function persistUsageSnapshot() {
    try {
      if (!state.usageCache) return;
      state.usageCache.cache_schema_version = USAGE_CACHE_SCHEMA_VERSION;
      localStorage.setItem(usageStorageKey, JSON.stringify(state.usageCache));
    } catch (_) {}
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

  function applyUsageSummary(data, revision, acctRev) {
    if (!data || typeof data !== 'object') return;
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
    usageSummaryCheckedAt = Date.now();
    state.usageStale = false;
    persistUsageSnapshot();
  }

  function redrawEngineQuota() {
    if (state.usageTab === 'quotas') redrawUsageView();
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
      ? {timeoutMs: 22000, timeoutMessage: '反重力配额查询超时，请稍后重试'}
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
  }

  function usageRefreshButtonState() {
    const phase = usageFeedback?.seq === state.usageReqSeq ? usageFeedback.phase : '';
    const busy = phase === 'busy';
    const label = busy ? '刷新中' : phase === 'done' ? '✓ 刷新完成' : phase === 'error' ? '刷新失败，重试' : quotaRefreshIconSvg() + '刷新';
    const tone = phase ? ` is-phase-${phase}` : '';
    return {label, tone, busy};
  }

  function usageRefreshButton() {
    const {label, tone, busy} = usageRefreshButtonState();
    return `<button type="button" class="soft-btn usage-refresh-btn${tone}${busy ? ' is-busy' : ''}" id="refreshUsageBtn" aria-live="polite" ${busy ? 'disabled aria-busy="true"' : ''}>${label}</button>`;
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
    return `${renderUsageTopRow()}<div class="usage-sheet-pane" data-usage-pane>${renderUsageSheetPane()}</div>`;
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
      // 单账号挂载的引擎已聚合进渠道卡，原生分组不再重复绘制。
      const nativePrimary = primary.filter(q => !mergedEngines.has(q.engine));
      const nativeSection = nativePrimary.length
        ? `<section class="usage-group" aria-label="官方订阅配额"><div class="usage-sec-head"><h4>官方订阅配额</h4></div>${nativePrimary.map((q) => renderQuotaCard(q)).join('')}</section>`
        : '';
      const idleHtml = idle.length
        ? `<details class="usage-unauth-group"><summary><span>未登录服务</span><span class="subtle-tag">${idle.length} 个未授权</span></summary><div class="usage-unauth-list">${idle.map((q) => renderQuotaCard(q)).join('')}</div></details>`
        : '';
      // 顶部只保留真实 429 限流提示，不再展示重复计数摘要条。
      const cooldownBanner = renderUsageCooldownBanner(data.active_cooldowns);
      return `${cooldownBanner}${nativeSection}${renderProviderBudgets(data.custom_providers || state.customProviders, '', byProvider)}${renderGatewayUsageCards(data.gateways)}${idleHtml}`;
    }

    return `<div id="usageAnalyticsPane">${renderUsageAnalyticsPane(data)}</div>`;
  }

  function renderUsageAnalyticsPane(data = state.usageCache) {
    const an = currentUsageAnalytics(data);
    const tot = an.totals || {};
    const daily = an.daily || [];
    const days = Number(an.days || state.usageDays || 7);

    return `
      <div class="chart-card usage-trend-card">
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
    `;
  }

  async function openUsageSheet(forceRefresh = false, initialTab = '', queryAgy = false) {
    if (initialTab) state.usageTab = initialTab;
    // 本地快照仍可首帧显示，久未打开时让后台有机会预热连接。
    if (Date.now() - usageSummaryCheckedAt >= 15000) state.usageStale = true;
    state.budgetEditingId = '';
    state.gwDetailOpen = false;
    openSheet('用量与配额', renderUsageSheetContent(), true);
    syncUsageMotionNumbers(usageBody());
    syncMotionSliders();
    return refreshUsageView(forceRefresh, queryAgy);
  }

  async function refreshUsageView(forceRefresh = false, queryAgy = false, forceQuota = forceRefresh) {
    const days = state.usageDays;
    // WS 刷新等待当前天数切换落盘后再发全量请求，避免其序号让轻量切换结果被丢弃。
    if (!forceRefresh && !forceQuota && usageDaysSwitch?.days === days) {
      const switched = await usageDaysSwitch.promise;
      if (!switched || state.usageDays !== days) return switched;
    }
    const currentAnalytics = currentUsageAnalytics();
    const fetchNeeded = !state.usageCache || state.usageStale || forceRefresh || forceQuota || Number(currentAnalytics.days) !== days;
    if (!fetchNeeded) return true;
    const active = usageLoad?.seq === state.usageReqSeq ? usageLoad : null;
    // 配额强刷可取代普通汇总；手动刷统计不加入已在途的远端强刷。
    const parallelStats = forceRefresh && !forceQuota && active?.force;
    if (active && (!forceQuota || active.force) && !parallelStats) {
      active.startAgy(queryAgy);
      if (forceRefresh && (usageFeedback?.seq !== active.seq || usageFeedback.phase !== 'busy')) {
        const feedback = beginUsageFeedback(active.seq);
        void active.promise.then(ok => finishUsageFeedback(feedback, ok ? 'done' : 'error'));
      }
      return active.promise;
    }
    const seq = parallelStats ? active.seq : ++state.usageReqSeq, revision = agyRevision, acctRev = accountQuotaRevision, budgetRev = providerBudgetRevision;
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
    const flight = {seq, force:forceQuota, startAgy};
    if (!parallelStats) usageLoad = flight;
    const feedback = forceRefresh ? beginUsageFeedback(seq) : null;
    startAgy(queryAgy);
    flight.promise = (async () => {
      let phase = 'error';
      try {
        const res = await apiFetch(`/api/usage/summary?days=${days}&force_quota=${forceQuota ? 'true' : 'false'}`, {silent:true});
        if (seq !== state.usageReqSeq || state.usageDays !== days) return false;
        const resAnalytics = res?.analytics || res?.usage;
        if (Number(resAnalytics?.days) !== days || (res?.days != null && Number(res.days) !== days)) return false;
        if (budgetRev !== providerBudgetRevision) res.custom_providers = state.customProviders;
        if (parallelStats) {
          const stats = {analytics:resAnalytics, usage:resAnalytics, exit_traffic:res.exit_traffic, custom_providers:res.custom_providers};
          active.stats = stats;
          if (state.usageCache) {
            const nextCache = {...state.usageCache, ...stats, cache_schema_version: USAGE_CACHE_SCHEMA_VERSION};
            mergeUsageAnalyticsByDays(state.usageCache, nextCache);
            state.usageCache = nextCache;
            persistUsageSnapshot();
          } else {
            applyUsageSummary(res, revision, acctRev);
          }
        } else {
          applyUsageSummary(flight.stats ? {...res, ...flight.stats, custom_providers:res.custom_providers} : res, revision, acctRev);
        }
        startAgy(queryAgy);
        if (res.custom_providers) state.customProviders = res.custom_providers;
        refreshOverview();
        redrawUsageView();
        scheduleUsageDaysPrefetch(days);
        phase = 'done';
        return true;
      } catch (err) {
        if (seq === state.usageReqSeq && usageVisible() && !state.usageCache) {
          usageBody().innerHTML = `<div class="err-banner">${escapeHtml(err.message)}</div>`;
        }
        return false;
      } finally {
        if (usageLoad === flight) usageLoad = null;
        if (feedback) finishUsageFeedback(feedback, phase);
      }
    })();
    return flight.promise;
  }

  // 首屏空闲静默预热：弹窗未打开也先把最新配额与统计落到缓存，打开时 0ms 出首帧。
  function prewarmUsageSnapshot() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return Promise.resolve(false);
    if (state.usageCache && !state.usageStale) return Promise.resolve(true);
    return Promise.resolve(refreshUsageView(false, false, false)).catch(() => false);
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
         <input id="kimiKeyInp" type="password" class="clean-input mono" placeholder="${config.has_key ? '当前已配置 ' + escapeHtml(config.masked_key) + '（输入新 Key 覆盖）' : '或粘贴 sk-kimi-... 专属密钥'}" />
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
      return `<tr${empty ? ' class="is-empty"' : ''}><td class="bill-no">#${turn.no}</td><td class="bill-model"><strong data-no="#${turn.no}">${escapeHtml(turn.model)}</strong>${meta ? `<small>${escapeHtml(meta)}</small>` : ''}</td>${phases}<td class="bill-cost${turn.known ? '' : ' is-unknown'}">${escapeHtml(costLabel(turn.cost, turn.known))}</td></tr>`;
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
    const modelCell = (name, sub) => `<td class="bill-model"><strong>${escapeHtml(name)}</strong>${sub ? `<small>${escapeHtml(sub)}</small>` : ''}</td>`;
    const body = normalized.map(({ row, price, cost, known }) => {
      const input = positive(row.input_tokens), cached = Math.min(input, positive(row.cached_tokens)), output = positive(row.output_tokens);
      const parts = [input - cached, cached, output], turns = positive(row.turns ?? row.turn_count);
      total.turns += turns; total.fresh += parts[0]; total.cached += cached; total.output += output;
      total.cost += positive(cost); total.known &&= Boolean(known);
      const rates = price.pricing_known ? [price.in_per_1m, price.cache_per_1m, price.out_per_1m].join(' / ') : '—';
      return `<tr${input || output ? '' : ' class="is-empty"'}>${modelCell(row.model || '默认', cleanEngineTitle(row.engine))}<td class="bill-turns" data-label="轮次">${turns}</td>${cacheCell(row)}${tokenCell(parts)}<td class="bill-rate" data-label="$/M">${escapeHtml(rates)}</td><td class="bill-cost${known ? '' : ' is-unknown'}">${escapeHtml(costLabel(cost, known))}</td></tr>`;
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
    const ctx=computeActiveContextStats(messages), groups=new Map();
    // 当前上下文仍按完整会话计算；账单仅累加非失败助手消息，cancelled / interrupted 保留。
    const billMessages=messages.filter(m=>m.role==='assistant'&&!isFailedUsageStatus(m.status));
    let billCost=0,billCostKnown=true;
    const phases=Object.fromEntries(phaseKeys.map(key=>[key,{tokens:0,cost_usd:0,estimated:false}]));
    const turns=billMessages.map((m,index)=>{
      const sm=ensureStageMetrics(m),key=JSON.stringify([m.engine,m.model]);
      billCost+=sm.cost_usd;billCostKnown &&= sm.cost_known;
      for(const phase of phaseKeys){const total=phases[phase],part=sm.phases[phase];total.tokens+=part.tokens;total.cost_usd+=part.cost_usd;total.estimated ||= part.estimated;}
      if(!groups.has(key))groups.set(key,{engine:m.engine,model:m.model,pricing:sm.pricing,cost_known:true,turns:0,input_tokens:0,cached_tokens:0,output_tokens:0,cost_usd:0});
      const group=groups.get(key); group.turns++;group.cost_known &&= sm.cost_known;
      for(const field of ['input_tokens','cached_tokens','output_tokens','cost_usd'])group[field]+=sm[field];
      return {no:index+1,time:fmtMsgTime(m.created_at),model:m.model||cleanEngineTitle(m.engine)||'默认',duration:m.duration_ms?fmtDuration(m.duration_ms):'',source:usageLabel(sm),phases:sm.phases,cost:sm.cost_usd,known:sm.cost_known};
    });
    const panel=(title,html)=>`<section class="chart-card"><h4>${title}</h4>${html}</section>`;
    openSheet('当前会话上下文与账单',`<div class="kpi-grid-3">${[['当前上下文',ctx.activeUsed==null?'占用未知':fmtTokens(ctx.activeUsed)+(ctx.win.known?' / '+fmtWindowTokens(ctx.ctxLimit):'')+' · '+ctx.win.label],['窗口占用比',ctx.pct==null?'未知':ctx.pct.toFixed(1)+'%'],['本会话费用（参考费率估算）',costLabel(billCost,billCostKnown)]].map(([label,value])=>`<div class="kpi-box"><div class="kpi-label">${label}</div><div class="kpi-val is-compact mono">${value}</div></div>`).join('')}</div><p class="quota-note">当前上下文优先按末步请求计算；下方为全会话累计消耗。</p>${panel('四阶段累计用量与费用',stageGrid(phases,billCostKnown))}${panel('按模型分类计费账单',modelBill(groups.values()))}${panel('逐轮阶段明细',turnBill(turns))}`,true);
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

