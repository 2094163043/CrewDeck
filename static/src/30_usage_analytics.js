  // 用量趋势、限额容量预测、账户用量与上下文明细。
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
      };
    }
    return {
      isDay: false, index: -1, date: '', label: `${days}天汇总`, badgeText: `${days}天汇总`, summary: usageTotalsAsDay(tot),
      byEngine: an?.by_engine || [], byModel: an?.by_model || fallbackModels || [],
    };
  }
  function trendMetrics(day) {
    const [fresh,cached,output] = dayParts(day);
    return `<div class="trend-stat trend-stat-tokens"><div class="trend-stat-top"><span>Tokens</span><strong>${fmtTokens(dayValue(day,'tokens'))}</strong></div><div class="trend-split">${[[cached,'命中',1],[fresh,'新增',0],[output,'输出',2]].map(([count,label,layer])=>`<span class="layer-${layer}">${label} ${fmtTokens(count)}</span>`).join('')}</div></div>
      <div class="trend-stat trend-stat-cost"><span>等效费用</span><strong>${fmtUsd(dayValue(day,'cost'))}</strong></div>
      <div class="trend-stat trend-stat-turns"><span>对话轮次</span><strong>${dayValue(day,'turns')} <small>轮</small></strong></div>`;
  }
  function renderTrendPanel(daily, totals, days = state.usageDays) {
    if (!daily.length) return '';
    const selected = selectedUsageIndex(daily), isDay = selected >= 0;
    const badgeText = isDay ? `已选 ${shortUsageDate(daily[selected])}` : `${days}天汇总`;
    const activeData = isDay ? daily[selected] : usageTotalsAsDay(totals);
    // 未选日期时展示周期汇总；选中某天后头部提供返回汇总的入口与提示。
    return `<div id="chartHoverLabel">
      <div class="trend-panel-head"><div class="trend-panel-selection"><span class="trend-selected${isDay ? '' : ' is-summary'}" aria-live="polite">${escapeHtml(badgeText)}</span><span class="trend-preview" hidden></span><button type="button" class="trend-today" data-usage-clear-day ${isDay ? '' : 'hidden'}>返回汇总</button></div>
      <span class="trend-totals">${isDay ? '' : '点击日期柱查看单日'}</span></div>
      <div class="trend-metrics">${trendMetrics(activeData)}</div></div>`;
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
    const an = state.usageCache?.analytics || {daily: [], totals: {}};
    const daily = an.daily || [], days = Number(an.days || state.usageDays || 7);
    const panel = card.querySelector('#chartHoverLabel');
    if (!daily.length || !panel || (!clear && index !== undefined && !daily[index])) return;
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
      metrics.innerHTML = trendMetrics(active >= 0 ? daily[active] : usageTotalsAsDay(an.totals || {}));
      syncUsageMotionNumbers(metrics, previousMetrics);
    }
    if (changed) syncMotionSliders();
    if (changed) {
      // 真正切换范围时原地刷新下方明细，避免整页重绘导致滚动跳动。
      const nextScope = resolveUsageScope(an, state.usageCache?.by_model);
      if (state.usageEngineFilter && nextScope.byEngine.every(row => row.engine !== state.usageEngineFilter)) state.usageEngineFilter = '';
      const detailsEl = card.closest?.('#sheetBody')?.querySelector?.('#usageScopeDetails') || (typeof document !== 'undefined' ? document.getElementById?.('usageScopeDetails') : null);
      if (detailsEl) detailsEl.innerHTML = renderUsageScopeDetails(an, state.usageCache?.by_model);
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
  function modelRanking(rows, scopeLabel = '') {
    const field=rows.some(row=>positive(row.cost_usd))?'cost_usd':'tokens';
    const top=[...rows].sort((first,second)=>positive(second[field])-positive(first[field])).slice(0,8);
    return `<section class="chart-card model-rank"><h4>模型费用 Top 8${scopeLabel ? ` <span class="usage-badge">${escapeHtml(scopeLabel)}</span>` : ''}${field==='tokens'&&rows.length?' · 暂无费用，按 Tokens 排序':''}</h4>${top.map((row,index)=>`<div class="rank-row"><div class="rank-top"><span class="rank-name"><strong>${index+1}. ${escapeHtml(row.model||'默认')}</strong> <small>${escapeHtml(cleanEngineTitle(row.engine))}</small></span><span class="rank-meta"><span class="rank-figures">${field==='cost_usd'?`<b class="rank-lead">${fmtUsd(positive(row.cost_usd))}</b><span class="rank-sub">${fmtTokens(row.tokens)} Tokens · ${positive(row.turns??row.turn_count)} 轮</span>`:`<b class="rank-lead">${fmtTokens(row.tokens)} Tokens</b><span class="rank-sub">${positive(row.turns??row.turn_count)} 轮</span>`}</span>${renderModelCachePill(row)}</span></div><div class="rank-bar-track" aria-hidden="true"><div class="rank-bar-fill" style="width:${Math.max(2, Math.min(100, positive(row[field])/(positive(top[0][field])||1)*100)).toFixed(1)}%"></div></div></div>`).join('')||'<p class="quota-note">暂无模型用量</p>'}</section>`;
  }
  // 底部明细整体跟随当前范围（单日或周期汇总），并保留引擎筛选。
  function renderUsageScopeDetails(an, fallbackModels = []) {
    const scope = resolveUsageScope(an, fallbackModels);
    const filter = state.usageEngineFilter, selectedEng = scope.byEngine.find(row => row.engine === filter);
    const models = scope.byModel.filter(row => !filter || row.engine === filter);
    const emptyHint = scope.isDay ? `${escapeHtml(scope.label)} 暂无已完成对话记录。` : '所选时间范围内暂无已完成对话记录。';
    const engineRows = scope.byEngine.length
      ? scope.byEngine.map((eb) => {
          const share = Math.min(100, positive(eb.share_pct));
          const title = cleanEngineTitle(eb.engine);
          return `
          <button type="button" class="engine-filter engine-share-row" data-usage-engine-filter="${escapeHtml(eb.engine)}" aria-pressed="${eb.engine===filter}" title="${escapeHtml(eb.engine===filter ? '取消筛选' : `只看 ${title} 的模型`)}">
            <span class="es-name"><strong>${escapeHtml(title)}</strong><small>${positive(eb.turns)} 轮 · 均耗时 ${(positive(eb.avg_ms) / 1000).toFixed(1)}s</small></span>
            <span class="es-val"><b>${fmtUsd(eb.cost_usd)}</b><small>${fmtTokens(eb.tokens)} · ${share}%</small></span>
            <span class="es-bar" aria-hidden="true"><i style="width:${share > 0 ? Math.max(1.5, share) : 0}%"></i></span>
          </button>`;
        }).join('')
      : `<div class="quota-note es-empty">${emptyHint}</div>`;
    return `
      <section class="chart-card usage-engine-share">
        <div class="breakdown-sec-title"><span>模型服务消耗分布</span><span class="usage-badge usage-scope-badge">${escapeHtml(scope.label)}</span></div>
        <div class="es-list">${engineRows}</div>
        ${filter?`<div class="filter-summary"><span>${escapeHtml(cleanEngineTitle(filter))} · ${fmtTokens(selectedEng?.tokens||0)} Tokens · ${fmtUsd(selectedEng?.cost_usd||0)} · ${positive(selectedEng?.turns)} 轮</span><button type="button" class="soft-btn is-sm" data-usage-engine-filter="">清除筛选</button></div>`:''}
      </section>
      ${modelRanking(models, scope.label)}
      <details class="chart-card usage-bill-details"><summary class="usage-bill-sum"><h4>按具体模型计费排行</h4><span class="usage-bill-hint"><span>${escapeHtml(scope.label)} · ${models.length} 个模型</span><span class="usage-bill-act" aria-hidden="true"></span></span></summary>${modelBill(models)}</details>
    `;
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
          ${keys.length ? gatewayChoices('调用 Key', 'key_id', keys.map(k => [k.id, gatewayKeyLabel(k)]), selectedKey.id) : '<p class="quota-note">暂无可导入的调用 Key</p>'}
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
    // 展示后端返回的全部账号，具体过滤由后端插件配置控制。
    const users = (Array.isArray(sub?.users) ? sub.users : []).map(u =>
      `<div class="gw-user"><div class="gw-user-head"><b>${escapeHtml(String(u.name || '未命名账号').trim())}</b>${(u.subscriptions || []).map(s => `<span class="plan-pill">${escapeHtml(s.name)}</span>`).join('')}<strong class="gw-balance mono">余额 ${usageMoney(u.balance)}</strong></div>
        ${(u.subscriptions || []).flatMap(s => (s.windows || []).filter(w => Number.isFinite(w.limit) && w.limit > 0 && Number.isFinite(w.used)).map(w => {
          const period = {daily: '日额度', weekly: '周额度', monthly: '月额度'}[w.period] || '额度';
          return `<label class="gw-window"><span>${period} · ${usageMoney(w.used)} / ${usageMoney(w.limit, budgetLimit)}</span><progress max="${w.limit}" value="${Math.max(0, Math.min(w.used, w.limit))}"></progress></label>`;
        })).join('')}</div>`).join('');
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
        <footer class="gw-usage-foot">${users}${imported(sub)}</footer>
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
    if (rq.unlimited) return `<div class="remote-quota-box"><div class="remote-quota-head"><span>远端实时额度</span><span class="remote-quota-tag">不限额</span></div><div class="remote-quota-unlimited">渠道已用 <strong class="mono">${used}</strong></div></div>`;
    // 仅余额模式：只有可用金额，没有总额与已用额度，不绘制空进度条。
    if (rq.balance_only === true || (rq.total == null && rq.remaining != null)) {
      const periodKey = String(rq.period_key || '').trim();
      const periodLabel = rq.period_label || ({total:'累计', all:'累计', daily:'每日', day:'每日', weekly:'每周', week:'每周', monthly:'每月', month:'每月', yearly:'每年', year:'每年'}[periodKey.toLowerCase()] || (periodKey ? '周期 ' + periodKey : ''));
      const period = periodLabel ? `<span class="remote-quota-tag">${escapeHtml(periodLabel)}</span>` : '';
      return `<div class="remote-quota-box is-balance"><div class="remote-quota-head"><span>远端实时余额${period}</span></div>
        <div class="remote-quota-unlimited">可用余额 <strong class="mono">${escapeHtml(rq.remaining_text ?? '—')}</strong></div></div>`;
    }
    // 进度按剩余额度展示，并约束在合法百分比范围内。
    const hasPct = rq.remaining_pct !== null && rq.remaining_pct !== undefined && rq.remaining_pct !== '' && Number.isFinite(Number(rq.remaining_pct));
    const remaining = hasPct ? Math.max(0, Math.min(100, Number(rq.remaining_pct))) : (rq.remaining === 0 ? 0 : 100);
    const exhausted = remaining === 0;
    const display = Number(remaining.toFixed(1));
    const summary = exhausted ? '已耗尽' : `余 ${display}%`;
    const periodKey = String(rq.period_key || '').trim();
    const periodLabel = rq.period_label || ({total:'累计', all:'累计', daily:'每日', day:'每日', weekly:'每周', week:'每周', monthly:'每月', month:'每月', yearly:'每年', year:'每年'}[periodKey.toLowerCase()] || (periodKey ? '周期 ' + periodKey : ''));
    const period = periodLabel ? `<span class="remote-quota-tag">${escapeHtml(periodLabel)}</span>` : '';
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
    const stats = [['今日消耗','today'],['累计消耗','total']].map(([label,key])=>{
      const tokens = positive(b[`${key}_tokens`]);
      const noPrice = live?.ok === true && !(positive(b[`${key}_cost_usd`]) > 0) && tokens > 0;
      const main = noPrice ? `${fmtTokens(tokens)} Tokens` : usageMoney(b[`${key}_cost_usd`]);
      const sub = noPrice ? '未登记模型单价' : (p.budget ? fmtTokens(b[`${key}_tokens`]) + ' Tokens' : '待刷新');
      return `<div><span>${label}</span><strong class="mono">${main}</strong><small class="mono">${sub}</small></div>`;
    }).join('');
    const mountPills = (mountedEngines || []).map(m => `<span class="channel-mount-pill">已挂：${escapeHtml(m.name)}</span>`).join('');
    const manageBtns = state.engineAccounts
      ? (mountedEngines || []).map(m => `<button type="button" class="soft-btn is-sm" data-manage-accounts="${escapeHtml(m.engine)}">${escapeHtml(m.name)} 账号</button>`).join('')
      : '';
    let toggle = '费用不限 · 设置';
    if (positive(b.daily_limit_usd)) toggle = `日 ${usageMoney(b.daily_limit_usd, budgetLimit)} · 调整`;
    else if (positive(b.total_limit_usd)) toggle = `总 ${usageMoney(b.total_limit_usd, budgetLimit)} · 调整`;
    if (b.exhausted) toggle = '已达限额 · 调整';
    const checkBtn = (label) => `<button type="button" class="soft-btn is-sm" data-check-provider-quota="${pid}" ${checking ? 'disabled aria-busy="true"' : ''}>${checking ? '查询中…' : label}</button>`;
    // 尚未拉到远端实时余额时，左栏空态框内已提供「立即查余额 / 配置余额查询」按钮，头部不再重复放同功能按钮。
    const quotaBtn = live ? checkBtn('↻ 查余额') : '';
    const remotePanel = live
      ? renderProviderRemoteQuota(live)
      : eff.enabled
        ? `<div class="budget-remote-empty"><span>余额监控：${escapeHtml(eff.label || eff.preset)}${eff.auto ? '（自动识别）' : ''}</span>${checkBtn('立即查余额')}</div>`
        : `<div class="budget-remote-empty"><span>尚未启用远端余额监控</span><button type="button" class="soft-btn is-sm" data-edit-custom-quota="${pid}">配置余额查询</button></div>`;
    return `<article class="quota-card budget-card${editing?' is-editing':''}" data-budget-card="${pid}"><div class="quota-head budget-card-head"><div class="quota-brand"><span class="provider-dot">${iconForEngine(p.id)}</span><strong>${escapeHtml(p.name)}</strong>${mountPills}</div>
      <div class="budget-card-actions">${quotaBtn}${manageBtns}<button type="button" class="budget-toggle${b.exhausted?' budget-stop':''}" data-budget-toggle="${pid}" aria-expanded="${editing}">${editing?'收起':toggle}</button></div></div>
      <div class="budget-card-body"><div class="budget-remote-panel">${remotePanel}</div><div class="budget-local-panel"><div class="budget-stats">${stats}</div></div></div>${bars}</article>`;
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
    return `<section class="budget-section usage-group" aria-label="API 渠道余额与预算"><div class="usage-sec-head"><h4>API 渠道余额与预算</h4><div class="quota-actions"><small>${escapeHtml(appTimezoneInfo().label)}自然日 · 达限即停</small><button type="button" class="soft-btn is-sm" data-gw-action="settings">管理渠道</button></div></div><div class="budget-cards">${list.map(p => renderProviderBudgetCard(p, mounted.get(p.id) || [])).join('')}</div>${panel}</section>`;
  }
  function editProviderBudget(id) {
    const body = usageBody(), section = body?.querySelector('.budget-section');
    if (!section) return false;
    const providers = state.usageCache?.custom_providers || state.customProviders;
    if (id && !providers.some(p => p.id === id && p.has_key)) return false;
    const previous = state.budgetEditingId;
    state.budgetEditingId = id;
    section.outerHTML = renderProviderBudgets(providers);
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
        section.outerHTML=renderProviderBudgets(providers, '限额已保存');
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
      if (live.balance_only || (live.total == null && live.remaining != null)) {
        return `<div class="channel-card-quota is-ok">实时余额 <strong class="mono">${escapeHtml(live.remaining_text ?? '—')}</strong></div>`;
      }
      const remPct = Number(live.remaining_pct ?? 100);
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
      { id: 'home_att', label: 'AT&T 家宽' },
      { id: 'cloud_us', label: '云端出口' },
      { id: 'home_us', label: '家宽出口' }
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
    return `<div class="remote-quota-section"><details class="remote-quota-config" id="remoteQuotaDetails"${enabled ? ' open' : ''}>
      <summary><span>远端余额 / 额度查询（可选）</span><span class="subtle-tag${statusOk ? ' is-ok' : ''}">${escapeHtml(statusText)}</span></summary>
      <div class="remote-quota-config-body">
        <label><span class="field-label">额度预设</span>
          <select id="cpRqPresetSel" name="rq_preset" class="clean-input">${options}</select></label>
        ${fields}
      </div>
    </details></div>`;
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

  function renderQuotaWindowsHtml(wins, credits = false) {
    if (!Array.isArray(wins) || wins.length === 0) return '';
    return `<div class="quota-win-list">${wins.map((w) => {
      const used = Math.min(100, Math.max(0, Number(w.used_pct || 0)));
      const remNum = Math.max(0, 100 - used);
      const rem = Number.isInteger(remNum) ? String(remNum) : remNum.toFixed(1);
      const usedStr = Number.isInteger(used) ? String(used) : used.toFixed(1);
      const tone = used >= 85 ? 'is-err' : (used >= 60 ? 'is-warn' : '');
      const clock = credits && !w.reset_at && !w.reset_at_iso && !w.reset_text && !w.expires_at_iso ? '' : fmtResetTime(w, credits);
      const rightTxt = w.value_text ? escapeHtml(w.value_text) : `剩余 ${rem}% (已用 ${usedStr}%)`;
      return `
        <div class="${w.is_primary ? 'quota-win-primary' : ''}">
          <div class="quota-win-top">
            <span class="${w.is_primary ? 'is-strong' : ''}">${escapeHtml(w.label)}</span>
            <span class="mono">${rightTxt}</span>
          </div>
          <div class="quota-bar-track"><div class="quota-bar-fill ${tone}" style="width:${remNum}%"></div></div>
          ${clock && `<div class="quota-note">${escapeHtml(clock)}</div>`}
        </div>
      `;
    }).join('')}</div>`;
  }

  function renderEngineLocalUsageStrip(engineId, isLoggedIn) {
    const an = (state.usageCache && state.usageCache.analytics) || {};
    const eb = (an.by_engine || []).find((x) => x.engine === engineId);
    const allMap = an.all_time_by_engine || {};
    const allEb = allMap[engineId];
    const hasActivity = Boolean((eb && eb.turns > 0) || (allEb && allEb.turns > 0));
    if (!isLoggedIn && !hasActivity) return '';

    const todayTok = eb ? Number(eb.today_tokens || 0) : 0;
    const winTok = eb ? Number(eb.tokens || 0) : 0;
    const winTurns = eb ? Number(eb.turns || 0) : 0;
    const winCost = eb ? Number(eb.cost_usd || 0) : 0;
    const daysLbl = Number(an.days || state.usageDays || 7);

    return `
      <div class="quota-local-strip mono">
        <span>本机消耗: 今日 <strong>${fmtTokens(todayTok)}</strong> Tokens</span>
        <span>${daysLbl}日 <strong>${fmtTokens(winTok)}</strong> (${winTurns} 轮 / ${fmtUsd(winCost)})</span>
      </div>
    `;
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
    if (engine === 'agy') {
      if (lowG.includes('gemini')) return lowM.includes('gemini') || lowM === '';
      if (lowG.includes('claude') || lowG.includes('gpt')) return /claude|gpt|^o[134]/.test(lowM);
    }
    if (engine === 'claude' && lowG.includes('opus')) return lowM.includes('opus');
    return true;
  }
  function fallbackForecastsForQuota(quota, analytics) {
    if (!quota?.logged_in || quota.display_mode === 'credits' || quota.engine === 'workbuddy') return [];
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
    if (Array.isArray(quota?.forecasts)) return quota.forecasts;
    const fromTop = Array.isArray(data?.quota_forecasts)
      ? data.quota_forecasts.filter(item => item && item.engine === quota?.engine)
      : null;
    if (fromTop && fromTop.length) return fromTop;
    if (Object.hasOwn(data || {}, 'quota_forecasts')) return [];
    return fallbackForecastsForQuota(quota, data?.analytics || {});
  }
  function forecastMethodBadge(method) {
    if (method === 'delta') return '<span class="subtle-tag is-ok">增量校准</span>';
    if (method === 'window') return '<span class="subtle-tag">周期推算</span>';
    if (method === 'fallback') return '<span class="subtle-tag">近似估算</span>';
    return '<span class="subtle-tag">待累积样本</span>';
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
  function renderForecastSlot(title, row) {
    if (!row) {
      return `
        <div class="forecast-slot is-empty">
          <div class="forecast-slot-head"><span>${escapeHtml(title)}</span><span class="mono">—</span></div>
          <div class="forecast-slot-main mono">暂无窗口数据</div>
          <div class="forecast-slot-meta">官方未返回该周期限额</div>
        </div>
      `;
    }
    const pctNum = Number(Number(row.used_pct || 0).toFixed(1));
    const remPct = Number(Number(row.remaining_pct ?? Math.max(0, 100 - pctNum)).toFixed(1));
    const hasEst = row.est_limit_tokens != null && row.est_limit_tokens > 0;
    const estMain = hasEst
      ? `${fmtForecastTokens(row.est_limit_tokens)} Tokens <span class="forecast-usd">/ ${escapeHtml(fmtForecastUsd(row.est_limit_cost_usd, row.cost_known))}</span>`
      : '<span class="is-muted">样本不足，暂无法预测</span>';
    const remLine = hasEst
      ? `预计剩余约 <strong>${fmtForecastTokens(row.est_remaining_tokens || 0)}</strong> Tokens / <strong>${escapeHtml(fmtForecastUsd(row.est_remaining_cost_usd, row.cost_known))}</strong>（余 ${remPct}%）`
      : escapeHtml(row.note || '产生消耗并刷新配额后自动估算');
    const usedLine = `已用 <strong>${fmtForecastTokens(row.window_tokens || 0)}</strong> Tokens (${escapeHtml(fmtForecastUsd(row.window_cost_usd || 0, row.cost_known || row.window_cost_usd > 0))}) · 消耗 <strong>${pctNum}%</strong>`;
    const deltaExtra = row.method === 'delta'
      ? ` · 校准段 +${Number(Number(row.sample_pct || 0).toFixed(1))}% = ${fmtForecastTokens(row.sample_tokens || 0)} / ${escapeHtml(fmtForecastUsd(row.sample_cost_usd || 0, row.cost_known))}`
      : '';
    return `
      <div class="forecast-slot${hasEst ? '' : ' is-empty'}">
        <div class="forecast-slot-head">
          <span>${escapeHtml(title)}</span>
          ${forecastMethodBadge(row.method)}
        </div>
        <div class="forecast-slot-main mono">${estMain}</div>
        <div class="forecast-slot-used mono">${usedLine}${deltaExtra}</div>
        <div class="forecast-slot-meta">${remLine}</div>
        ${renderForecastModels(row)}
      </div>
    `;
  }
  function renderQuotaForecastCard(data) {
    const quotas = data?.quotas || [];
    const groups = [];
    for (const quota of quotas) {
      if (!quota?.logged_in || quota.display_mode === 'credits' || quota.engine === 'workbuddy') continue;
      const rows = forecastsForQuota(quota, data);
      if (!rows.length) continue;
      const byGroup = new Map();
      for (const row of rows) {
        const gkey = row.group || '';
        const bucket = byGroup.get(gkey) || { engine: quota.engine, name: quota.name || cleanEngineTitle(quota.engine), account: row.account || quota.account || '', group: gkey, fiveHour: null, weekly: null, monthly: null };
        if (row.window === '5h' && !bucket.fiveHour) bucket.fiveHour = row;
        if (row.window === 'weekly' && !bucket.weekly) bucket.weekly = row;
        if (row.window === 'monthly' && !bucket.monthly) bucket.monthly = row;
        byGroup.set(gkey, bucket);
      }
      const list = [...byGroup.values()];
      const isActive = g => Boolean(g.fiveHour?.used_pct > 0 || g.weekly?.used_pct > 0 || g.monthly?.used_pct > 0);
      const hasActive = list.some(isActive);
      for (const g of list) {
        if (hasActive && !isActive(g)) continue;
        groups.push(g);
      }
    }
    if (!groups.length) {
      return `
        <section class="chart-card quota-forecast-card">
          <div class="usage-sec-head forecast-card-head">
            <h4>5h / 周 / 月限额容量预测</h4>
            <span class="subtle-tag">等待配额与本机消耗数据</span>
          </div>
          <div class="quota-note">刷新已登录引擎配额（AGY 请点击「查询配额」）并在本工作台产生对话消耗后，将自动按已用 Token、等效费用与消耗比例推算 5h、周及月限额上限。</div>
        </section>
      `;
    }
    const itemsHtml = groups.map(g => {
      const slots = [g.fiveHour, g.weekly, g.monthly].filter(Boolean);
      const noteText = slots.find(r => r.est_limit_tokens > 0 && r.note && !slots.some(other => !(other.est_limit_tokens > 0) && other.note === r.note))?.note;
      return `
        <div class="forecast-group">
          <div class="forecast-group-head">
            <span class="forecast-brand"><span class="provider-dot">${iconForEngine(g.engine)}</span><strong>${escapeHtml(cleanEngineTitle(g.engine))}</strong>${g.group ? `<span class="plan-pill mono">${escapeHtml(g.group)}</span>` : ''}${g.account ? `<small class="mono">${escapeHtml(g.account)}</small>` : ''}</span>
          </div>
          <div class="forecast-grid">
            ${renderForecastSlot('预计 5h 总限额', g.fiveHour)}
            ${renderForecastSlot('预计周总限额', g.weekly)}
            ${g.monthly ? renderForecastSlot('预计月总限额', g.monthly) : ''}
          </div>
          ${noteText ? `<div class="forecast-group-note">${escapeHtml(noteText)}</div>` : ''}
        </div>
      `;
    }).join('');
    return `
      <section class="chart-card quota-forecast-card">
        <div class="usage-sec-head forecast-card-head">
          <h4>5h / 周 / 月限额容量预测</h4>
          <span class="subtle-tag mono">按本机消耗与额度占比推算</span>
        </div>
        ${itemsHtml}
      </section>
    `;
  }
  function renderCardForecastStrip(quota, data) {
    const rows = forecastsForQuota(quota, data).filter(r => r.est_limit_tokens != null && r.est_limit_tokens > 0);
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
    for (const item of Object.values(prevCache?.analytics_by_days || {})) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const key = String(Number(item.days));
        if (Number(item.days) > 0) map[key] = item;
      }
    }
    for (const item of [prevCache?.analytics, nextData?.analytics]) {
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
    if (Number(cache.analytics?.days) === targetDays) return {hit: cache.analytics, exact: true};
    const key = String(targetDays);
    const archived = cache.analytics_by_days?.[key];
    if (archived && typeof archived === 'object' && !Array.isArray(archived)) return {hit: archived, exact: true};
    const wider = [cache.analytics, ...Object.values(cache.analytics_by_days || {})].find(item =>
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

  async function changeUsageDays(days) {
    if (!Number.isFinite(days) || days <= 0) return;
    const seq = ++state.usageReqSeq, revision = agyRevision, acctRev = accountQuotaRevision, previous = state.usageDays, budgetRev = providerBudgetRevision;
    syncMotionSliders();
    // 请求前保存日期锁，异步响应返回时恢复仍属于目标窗口的选择。
    const prevAnalytics = state.usageCache?.analytics, desiredSelectedDate = state.usageSelectedDate;
    state.usageDays = days;
    const {hit: cachedAnalytics, exact} = resolveCachedUsageAnalytics(state.usageCache, days);
    let optimisticSig = '';
    if (cachedAnalytics && state.usageCache) {
      state.usageCache = {...state.usageCache, analytics: cachedAnalytics};
      optimisticSig = exact ? usageAnalyticsSignature(cachedAnalytics) : '';
      redrawUsageAnalyticsPane();
      if (!exact) syncUsageDaysControlsDom(days, true);
    } else {
      // 冷窗口也必须在首个 await 前反馈按钮状态。
      syncUsageDaysControlsDom(days, true);
    }
    try {
      const res = await apiFetch(`/api/usage/summary?days=${days}`, {silent: true});
      if (seq !== state.usageReqSeq) return;
      let restoredDate = false;
      if (budgetRev !== providerBudgetRevision) res.custom_providers = state.customProviders;
      if (desiredSelectedDate && !state.usageSelectedDate && Array.isArray(res?.analytics?.daily) && res.analytics.daily.some(d => d?.date === desiredSelectedDate)) {
        state.usageSelectedDate = desiredSelectedDate;
        restoredDate = true;
      }
      applyUsageSummary(res, revision, acctRev);
      const paneMounted = typeof window !== 'undefined' && Boolean(window.HTMLElement && usageBody()?.querySelector?.('#usageAnalyticsPane') instanceof window.HTMLElement);
      if (paneMounted && optimisticSig && !restoredDate && optimisticSig === usageAnalyticsSignature(res?.analytics)) {
        // 后台 SWR 统计未变化时仅更新控件，保留鼠标悬浮态并避免重建 SVG。
        syncUsageDaysControlsDom(days, false);
      } else {
        redrawUsageAnalyticsPane();
      }
    } catch (error) {
      if (seq === state.usageReqSeq) {
        if (prevAnalytics && state.usageCache) state.usageCache = {...state.usageCache, analytics: prevAnalytics};
        state.usageDays = state.usageCache?.analytics?.days || previous;
        if (desiredSelectedDate && !state.usageSelectedDate) state.usageSelectedDate = desiredSelectedDate;
        redrawUsageAnalyticsPane();
        syncUsageDaysControlsDom(state.usageDays, false);
        showToast(error.message);
      }
    }
  }
  function handleUsageChoice(target) {
    const button = target.closest('[data-usage-metric],[data-usage-engine-filter],[data-load-acct-quotas],[data-usage-switch-acct],[data-acct-toggle],[data-acct-expand-all],[data-acct-show-more]');
    if (!button) return false;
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
    // 单账号详情原地展开/收起：只改当前节点状态，避免整页重绘导致滚动跳动。
    if (button.dataset.acctToggle !== undefined) {
      state.usageExpandedAccts ||= {};
      const key = button.dataset.acctToggle;
      const expanded = !state.usageExpandedAccts[key];
      if (expanded) state.usageExpandedAccts[key] = true;
      else delete state.usageExpandedAccts[key];
      const inner = button.closest('.multi-acct-inner');
      if (inner) {
        inner.classList.toggle('is-expanded', expanded);
        button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        const detail = inner.querySelector('.multi-acct-detail');
        if (detail) detail.hidden = !expanded;
      }
      syncMultiAccountExpandAll(button.closest('.multi-acct-quotas'));
      return true;
    }
    // 整组账号统一展开/收起：按 data-expand-next 原地批量切换。
    if (button.dataset.acctExpandAll !== undefined) {
      state.usageExpandedAccts ||= {};
      const expand = button.dataset.expandNext === '1';
      const container = button.closest('.multi-acct-quotas');
      if (container) {
        container.querySelectorAll('[data-acct-card]').forEach((card) => {
          const key = card.dataset.acctCard;
          if (!key) return;
          if (expand) state.usageExpandedAccts[key] = true;
          else delete state.usageExpandedAccts[key];
          card.classList.toggle('is-expanded', expand);
          const toggle = card.querySelector('[data-acct-toggle]');
          if (toggle) toggle.setAttribute('aria-expanded', expand ? 'true' : 'false');
          const detail = card.querySelector('.multi-acct-detail');
          if (detail) detail.hidden = !expand;
        });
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
      const quota = (state.usageCache?.quotas || []).find(row => row && row.engine === engine);
      if (container && quota) container.outerHTML = renderMultiAccountQuotaSublist(quota);
      else redrawUsageView();
      return true;
    }
    const {usageMetric,usageEngineFilter}=button.dataset;
    if(Object.hasOwn(usageMetrics,usageMetric))state.usageMetric=usageMetric;
    if(usageEngineFilter!==undefined)state.usageEngineFilter=state.usageEngineFilter===usageEngineFilter?'':usageEngineFilter;
    redrawUsageView();
    syncMotionSliders();
    if(usageMetric) $('sheetBody').querySelector(`[data-usage-metric="${usageMetric}"]`)?.focus();
    return true;
  }

  // 渲染配额卡片内的分账号容量与限额子列表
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

  function accountQuotaButton(engine, label, management = false) {
    const busy = state.acctQuotaLoading[engine]?.force;
    const attr = management ? 'data-account-action="refresh-quotas"' : `data-load-acct-quotas="${escapeHtml(engine)}"`;
    return `<button type="button" class="soft-btn is-sm${busy ? ' is-busy' : ''}" ${attr} data-quota-label="${escapeHtml(label)}"${busy ? ' disabled aria-busy="true"' : ''}>${busy ? '刷新中…' : escapeHtml(label)}</button>`;
  }

  function mergeAccountQuotaCard(card, accounts) {
    const active = accounts.find(a => a.is_active);
    if (active) {
      const {account_id, account_label, is_active, gateway_binding, ...quota} = active;
      Object.assign(card, quota, {active_account_id:account_id, active_account_label:account_label});
    }
    Object.assign(card, {accounts_quotas:accounts, account_count:accounts.length});
  }

  // 多账号列表默认最多展示 5 条，超出部分折叠，避免账号较多时页面过长。
  const MULTI_ACCT_VISIBLE_LIMIT = 5;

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
  function shortQuotaWindowLabel(engine, win) {
    const label = String(win?.label || '').trim();
    const kind = String(win?.window || '').trim().toLowerCase();
    let period = '';
    if (kind === '5h' || /5\s*(?:h|小时)/i.test(label)) period = '5h';
    else if (kind === 'weekly' || /weekly|7\s*(?:d|天)|周/i.test(label)) period = '周';
    else if (kind === 'monthly' || /monthly|月度|月限额|月额度|月配额/i.test(label)) period = '月';
    let prefix = '';
    if (/gemini/i.test(label)) prefix = 'Gem';
    else if (/claude|gpt/i.test(label)) prefix = 'Cld';
    if (!period) period = label || '额度';
    return prefix ? `${prefix} ${period}` : period;
  }

  // 账号紧凑摘要：积分制展示可用积分胶囊，窗口制展示各窗口剩余百分比胶囊。
  // showPlanTag 仅在多账号套餐不一致时开启，避免相同套餐标签重复刷屏。
  function renderCompactAccountMetrics(engine, acct, showPlanTag = false) {
    if (!acct || !acct.logged_in) {
      return '<span class="multi-acct-pill is-muted">未登录</span>';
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
      const title = `可用 ${availTxt} 积分${capTxt ? ` / 总额 ${capTxt}` : ''} · 已用 ${usedPct.toFixed(0)}%`;
      const planTag = showPlanTag && acct.plan
        ? `<span class="multi-acct-plan-tag mono">${escapeHtml(acct.plan)}</span>`
        : '';
      // 国际站账号 checkin 为空，绝不渲染任何签到文案。
      const checkinTags = acct.checkin
        ? `${acct.checkin.today_checked_in ? '<span class="multi-acct-pill is-ok">✓ 已签</span>' : ''}${acct.checkin.paused_reason ? `<span class="multi-acct-pill is-warn" title="${escapeHtml(acct.checkin.paused_reason)}">风控</span>` : ''}`
        : '';
      // 最早到期且仍有余分的积分包决定紧凑行到期标签；无有效未来到期时间时不渲染。
      let expMs = null;
      const nowMs = Date.now();
      for (const item of Array.isArray(acct.credit_expiries) ? acct.credit_expiries : []) {
        const t = quotaTimestamp(item?.expires_at_iso);
        if (t === null || t <= nowMs || !(Number(item?.remain) > 0)) continue;
        if (expMs === null || t < expMs) expMs = t;
      }
      if (expMs === null) {
        const fallback = quotaTimestamp(acct.nearest_expire_at_iso) ?? quotaTimestamp(acct.nearest_expire_at);
        if (fallback !== null && fallback > nowMs) expMs = fallback;
      }
      const expTone = expMs === null ? '' : (expMs - nowMs <= 72 * 3600000 ? 'is-err' : (expMs - nowMs <= 7 * 86400000 ? 'is-warn' : ''));
      const expTag = expMs !== null
        ? `<span class="multi-acct-pill multi-acct-expiry-pill mono ${expTone}" title="最近到期：${escapeHtml(fmtCreditExpiry(expMs))}">到期 ${escapeHtml(fmtShortCreditExpiry(expMs))}</span>`
        : '';
      return `<span class="multi-acct-credit-pill mono ${tone}" title="${escapeHtml(title)}"><strong class="mono">${escapeHtml(availTxt)}</strong>${capTxt ? `<small>/${escapeHtml(capTxt)}</small>` : ''}<span> 积分</span><i class="multi-acct-mini-track" aria-hidden="true"><i class="${tone}" style="width:${remPct.toFixed(1)}%"></i></i></span>${expTag}${planTag}${checkinTags}`;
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

  // 同步「全部展开 / 全部收起」按钮的文案与下一次动作。
  function syncMultiAccountExpandAll(container) {
    if (!container) return;
    const btn = container.querySelector('[data-acct-expand-all]');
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

  function renderMultiAccountQuotaSublist(q) {
    if (q.is_custom || !state.engineAccounts) return "";
    const grp = engineGroup(q.engine);
    const { list, totalCount } = resolveMultiAccountList(q);
    if (totalCount <= 1) return "";
    if (list.length <= 1) {
      return `<div class="multi-acct-quotas">${accountQuotaButton(q.engine, `查看全部 ${totalCount} 个账号的容量与限额`)}</div>`;
    }
    // 展开态与折叠态均按需懒初始化，默认全部收起、仅展示前 5 条。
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
      // 活跃账号被折叠时优先保留，放到第 1 位且仍只展示 5 条。
      if (activeAcct && !visible.some(a => a.account_id === activeAcct.account_id)) {
        visible = [activeAcct, ...visible.slice(0, MULTI_ACCT_VISIBLE_LIMIT - 1)];
      }
      // 子代理在用账号同样必须在折叠态可见：活跃账号固定首位，其余补足 4 条后再追加，总条数保持 5 条。
      if (subagentOnlyId && !visible.some(a => a.account_id === subagentOnlyId)) {
        const rest = visible.filter(a => a.account_id !== activeAcct?.account_id);
        visible = [...(activeAcct ? [activeAcct] : []), ...rest].slice(0, MULTI_ACCT_VISIBLE_LIMIT - 1).concat(subagentAcct);
      }
      hiddenCount = list.length - visible.length;
    }
    const acctKeyOf = acct => `${q.engine}:${acct.account_id ?? ''}`;
    const detailIdOf = acct => `multi-acct-detail-${q.engine}-${String(acct.account_id ?? 'default').replace(/[^A-Za-z0-9_-]/g, '_')}`;
    const allExpanded = visible.length > 0 && visible.every(a => Boolean(state.usageExpandedAccts[acctKeyOf(a)]));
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
      // 仅非活跃的子代理在用账号追加标识，当前使用徽标保持原样。
      const subagentBadge = !acct.is_active && subagentOnlyId && acct.account_id === subagentOnlyId
        ? '<span class="subtle-tag is-accent" data-subagent-active-badge="1" title="当前主审子做子代理正在使用此账号">子代理在用</span>'
        : '';
      // 主模型锁定徽标：账号与锁定目标一致时展示，与「当前使用」「子代理在用」标签并列不重叠。
      const lockBadge = lockedId && lockedId === acct.account_id
        ? '<span class="multi-acct-lock-badge" data-account-locked-badge="1">已锁定</span>'
        : '';
      const issue = accountQuotaIssue(acct);
      const issueDot = issue
        ? `<span class="multi-acct-issue-dot" title="${escapeHtml(issue)}" aria-label="额度异常"></span>`
        : '';
      const metricsHtml = renderCompactAccountMetrics(q.engine, acct, showPlanTag);
      // 紧凑行右侧操作区独立于展开按钮，避免点击操作时误触折叠。
      const isWbChina = q.engine === 'workbuddy' && acct.logged_in && Boolean(acct.checkin);
      const hasClaimBtn = Boolean(isWbChina && !acct.checkin.today_checked_in);
      const claimBtn = hasClaimBtn
        ? `<button type="button" class="soft-btn is-sm is-accent" data-wb-claim-acct="${escapeHtml(acct.account_id || '')}">立即领 +${acct.checkin.daily_credit || 100}</button>`
        : '';
      const switchBtn = !acct.is_active
        ? `<button type="button" class="soft-btn is-sm${hasClaimBtn ? '' : ' is-accent'}" data-usage-switch-acct="${escapeHtml(acct.account_id || '')}" data-engine="${escapeHtml(q.engine)}">切换使用</button>`
        : '';
      const actionsHtml = claimBtn || switchBtn
        ? `<div class="multi-acct-actions">${claimBtn}${switchBtn}</div>`
        : '';
      // 详情区沿用原有字段组织方式，便于保持既有信息密度与测试契约。
      const loginTag = `<span class="subtle-tag">${acct.logged_in ? "已登录" : "未登录"}</span>`;
      const planPill = acct.plan ? `<span class="plan-pill mono">${escapeHtml(acct.plan)}</span>` : "";
      const acctInfo = acct.account ? `<span class="mono">${escapeHtml(acct.account)}</span>` : "";
      const updated = quotaTimestamp(acct.updated_at);
      const status = [issue, updated && `上次更新 ${quotaClock.format(updated)}`].filter(Boolean).join(' · ');
      const winsHtml = renderQuotaWindowsHtml(normalizeQuotaWindows(q.engine, acct.windows || []), acct.display_mode === "credits");
      const validForecasts = (acct.forecasts || []).filter(f => f && f.est_limit_tokens > 0);
      const forecastLine = validForecasts.length
        ? `<div class="quota-note mono">${validForecasts.map(f => `${escapeHtml(f.label || f.window || "额度")} 上限 ≈ ${fmtForecastTokens(f.est_limit_tokens)} / 余 ${fmtForecastTokens(f.est_remaining_tokens || 0)}`).join(" · ")}</div>`
        : "";
      // WorkBuddy 中国站详情区只保留签到状态与自动领开关，领取按钮已固定在紧凑行右侧。
      let checkinHtml = "";
      if (isWbChina) {
        const ck = acct.checkin, credit = ck.daily_credit || 100;
        const streak = ck.streak_days ? `（连签 ${ck.streak_days} 天）` : "";
        // 签到消息仅在存在时作为状态标签的悬浮提示，避免空数据渲染多余属性。
        const tagTitle = ck.last_message ? ` title="${escapeHtml(ck.last_message)}"` : "";
        const stateTxt = ck.today_checked_in ? `✓ 今日 +${credit} 积分已领${streak}` : `今日 +${credit} 待领${streak}`;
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
              <button type="button" class="soft-btn is-sm" data-wb-toggle="${ck.auto_enabled ? "0" : "1"}" data-wb-acct="${escapeHtml(acct.account_id || '')}" title="当天使用该账号时在使用过程中自动签到，未使用时按随机时间兜底">${escapeHtml(autoTxt)}</button>
            </div>
          </div>
          ${ck.paused_reason ? `<div class="quota-note" style="color:var(--warn);">风控保护: ${escapeHtml(ck.paused_reason)}</div>` : ""}
        `;
      }
      return `
        <div class="multi-acct-item">
          <div class="multi-acct-inner${acct.is_active ? ' is-active' : ''}${expanded ? ' is-expanded' : ''}" data-acct-card="${escapeHtml(acctKey)}">
            <div class="multi-acct-row">
              <button type="button" class="multi-acct-toggle" data-acct-toggle="${escapeHtml(acctKey)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${escapeHtml(detailId)}">
                <span class="multi-acct-caret" aria-hidden="true">▸</span>
                <span class="multi-acct-ident"><strong class="multi-acct-name">${label}</strong>${activeBadge}${subagentBadge}${lockBadge}${issueDot}</span>
                <span class="multi-acct-metrics">${metricsHtml}</span>
              </button>
              ${actionsHtml}
            </div>
            <div class="multi-acct-detail" id="${escapeHtml(detailId)}"${expanded ? '' : ' hidden'}>
              <div class="multi-acct-meta">${loginTag}${planPill}${acctInfo}${status ? `<span class="quota-note">${escapeHtml(status)}</span>` : ''}</div>
              ${renderCreditExpiries(acct)}
              ${winsHtml}
              ${forecastLine}
              ${checkinHtml}
            </div>
          </div>
        </div>
      `;
    }).join("");
    const expandAllBtn = `<button type="button" class="soft-btn is-sm" data-acct-expand-all="${escapeHtml(q.engine)}" data-expand-next="${allExpanded ? '0' : '1'}">${allExpanded ? '全部收起' : '全部展开'}</button>`;
    let moreBtn = '';
    if (folded) {
      moreBtn = showAll
        ? `<button type="button" class="soft-btn is-sm multi-acct-more-btn" data-acct-show-more="${escapeHtml(q.engine)}" data-show-next="0">收起其余账号 ▴</button>`
        : `<button type="button" class="soft-btn is-sm multi-acct-more-btn" data-acct-show-more="${escapeHtml(q.engine)}" data-show-next="1">展开其余 ${hiddenCount} 个账号（共 ${list.length} 个） ▾</button>`;
    }
    return `
      <div class="multi-acct-quotas" data-multi-acct-engine="${escapeHtml(q.engine)}">
        <div class="multi-acct-head">
          <span>各账号容量与限额（共 ${list.length} 个账号）</span>
          <div class="multi-acct-head-actions">
            ${expandAllBtn}
            ${accountQuotaButton(q.engine, '↻ 刷新各号')}
          </div>
        </div>
        ${itemsHtml}
        ${moreBtn}
      </div>
    `;
  }

  function renderQuotaCard(q) {
    const iconSvg = iconForEngine(q.engine);
    const localStrip = renderEngineLocalUsageStrip(q.engine, Boolean(q.logged_in));
    // 右上角多账号管理快捷按钮
    const manageAcctBtn = !q.is_custom && state.engineAccounts
      ? `<button type="button" class="soft-btn is-sm" data-manage-accounts="${escapeHtml(q.engine)}">账号管理${(engineGroup(q.engine).items?.length || 0) > 1 ? " (" + engineGroup(q.engine).items.length + ")" : ""}</button>`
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

    // 多账号列表解析放在分支前，单账号场景仍走原有完整渲染。
    const multi = resolveMultiAccountList(q);

    // 积分制通用卡片：不再只绑定 workbuddy，任意 credits 引擎直接复用同一套渲染。
    if (q.display_mode === 'credits' || q.engine === 'workbuddy') {
      const ptyEngine = escapeHtml(q.engine || 'workbuddy');
      const actionBtn = q.logged_in
        ? `<button type="button" class="soft-btn is-sm" data-pty-usage="${ptyEngine}">打开终端</button>`
        : `<button type="button" class="soft-btn is-sm" data-login-engine="${ptyEngine}">一键登录</button>`;

      const wbWins = Array.isArray(q.windows) ? q.windows : [];
      let creditsHtml = '';
      if (q.logged_in && q.credits_total !== null && q.credits_total !== undefined) {
        const capTxt = q.credits_capacity
          ? `总额 ${escapeHtml(q.credits_capacity)} / 已用 ${escapeHtml(q.credits_used || '0')} (${escapeHtml(String(q.credits_used_pct || 0))}%)`
          : '官方实时同步';
        creditsHtml = `
          <div class="wb-credits-hero">
            <div>
              <span class="wb-credits-num mono">${escapeHtml(q.credits_total)}</span>
              <span class="wb-credits-unit">剩余可用积分</span>
            </div>
            <span class="wb-group-pill mono">${capTxt}</span>
          </div>
          ${renderQuotaWindowsHtml(wbWins.length > 1 ? wbWins.slice(1) : wbWins, true)}
        `;
      } else if (wbWins.length > 0) {
        creditsHtml = renderQuotaWindowsHtml(wbWins, true);
      }

      let checkinHtml = '';
      if (q.logged_in && q.checkin) {
        const ck = q.checkin;
        const streakTxt = ck.streak_days ? ` (连签 ${ck.streak_days} 天)` : '';
        // 签到消息仅在存在时作为状态标签的悬浮提示，国际站空签到数据据此保持不渲染。
        const tagTitle = ck.last_message ? ` title="${escapeHtml(ck.last_message)}"` : '';
        const leftBadge = ck.today_checked_in
          ? `<span class="subtle-tag is-ok"${tagTitle}>✓ 今日 +${ck.daily_credit || 100} 积分已领${escapeHtml(streakTxt)}</span>`
          : `<span class="subtle-tag"${tagTitle}>今日 +${ck.daily_credit || 100} 积分待领${escapeHtml(streakTxt)}</span>
             <button type="button" class="soft-btn is-sm is-accent" id="wbClaimNowBtn">立即领 +${ck.daily_credit || 100}</button>`;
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
              <button type="button" class="soft-btn is-sm" data-wb-toggle="${ck.auto_enabled ? '0' : '1'}" title="当天使用该账号时在使用过程中自动签到，未使用时按随机时间兜底">${escapeHtml(autoTxt)}</button>
            </div>
          </div>
          ${ck.paused_reason ? `<div class="quota-note" style="color:var(--warn);">风控保护: ${escapeHtml(ck.paused_reason)}</div>` : ''}
        `;
      }

      // 多账号场景：卡头只展示引擎与账号汇总，单账号明细全部下沉到折叠子列表。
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
        const totalAvail = loggedIn.reduce((sum, a) => sum + (parseQuotaNum(a.credits_total ?? a.credits) || 0), 0);
        const totalCap = loggedIn.reduce((sum, a) => sum + (parseQuotaNum(a.credits_capacity) || 0), 0);
        const chinaCount = multi.list.filter(a => a.checkin).length;
        const pendingCount = loggedIn.filter(a => a.checkin && !a.checkin.today_checked_in).length;
        const seatTxt = totalCap > 0
          ? `总额 ${fmtCompactCredit(totalCap)} · ${loggedIn.length}/${multi.list.length} 已登录`
          : `${loggedIn.length}/${multi.list.length} 已登录`;
        const checkinPill = chinaCount > 0
          ? (pendingCount > 0
            ? `<span class="subtle-tag is-warn">${pendingCount} 号待签到</span>`
            : '<span class="subtle-tag is-ok">✓ 今日已全签</span>')
          : '';
        return `
          <div class="quota-card">
            <div class="quota-head">
              <div class="quota-brand">
                <span class="provider-dot">${iconSvg}</span>
                <span>${escapeHtml(cleanEngineTitle(q.engine))}</span>
                <span class="plan-pill mono">共 ${multi.list.length} 个账号</span>
                ${headerAcctLabel ? `<span style="font-size:11.5px;font-weight:400;color:var(--ink-3);" class="mono">${escapeHtml(headerAcctLabel)}</span>` : ''}
              </div>
              <div class="quota-actions">${actionBtn}${manageAcctBtn}</div>
            </div>
            <div class="wb-multi-summary">
              <div class="wb-multi-summary-left">
                <span class="wb-multi-total mono">${escapeHtml(fmtCompactCredit(totalAvail))}</span>
                <span>全部 ${loggedIn.length} 号合计可用积分</span>
              </div>
              <div class="wb-multi-summary-right">
                <span class="wb-group-pill mono">${escapeHtml(seatTxt)}</span>
                ${checkinPill}
              </div>
            </div>
            ${renderMultiAccountQuotaSublist(q)}
            ${localStrip}
          </div>
        `;
      }

      return `
        <div class="quota-card">
          <div class="quota-head">
            <div class="quota-brand">
              <span class="provider-dot">${iconSvg}</span>
              <span>${escapeHtml(cleanEngineTitle(q.engine))}</span>
              ${q.plan ? `<span class="plan-pill mono">${escapeHtml(q.plan)}</span>` : `<span class="subtle-tag">${q.logged_in ? '已就绪' : '未登录'}</span>`}
              ${q.account ? `<span style="font-size:11.5px;font-weight:400;color:var(--ink-3);" class="mono">${escapeHtml(q.account)}</span>` : ''}
            </div>
            <div class="quota-actions">${actionBtn}${manageAcctBtn}</div>
          </div>
          ${creditsHtml}
          ${renderCreditExpiries(q)}
          ${checkinHtml}
          ${noteText ? `<div class="quota-note"${noteTitle}>${escapeHtml(noteText)}</div>` : ''}
          ${renderMultiAccountQuotaSublist(q)}
          ${localStrip}
        </div>
      `;
    }

    // 5h / Weekly Percentage Window Cards (AGY, Codex, Claude, Kimi, GLM, Muse)
    const wins = normalizeQuotaWindows(q.engine, q.windows);
    const winHtml = renderQuotaWindowsHtml(wins);

    let actionBtns = '';
    if (q.engine === 'agy') {
      actionBtns = q.logged_in
        ? `<button type="button" class="soft-btn is-sm is-accent" id="agyQueryQuotaBtn" ${agyQuery ? 'disabled aria-busy="true"' : ''}>${agyQuery ? '查询中…' : '查询配额'}</button>
           <button type="button" class="soft-btn is-sm" data-pty-usage="agy">终端 /usage</button>`
        : `<button type="button" class="soft-btn is-sm" data-login-engine="agy">一键登录</button>`;
    } else if (q.engine === 'glm') {
      actionBtns = `<button type="button" class="soft-btn is-sm ${q.logged_in ? '' : 'is-accent'}" data-cfg-glm="1">${q.logged_in ? '更换 Key' : '配置 Key'}</button>`;
    } else if (q.engine === 'kimi') {
      actionBtns = `
        <button type="button" class="soft-btn is-sm" data-cfg-kimi="1">${state.kimiConfig.has_key ? '更换 Key' : '配置 Key'}</button>
        <button type="button" class="soft-btn is-sm" data-login-engine="kimi">${q.logged_in ? '终端 /usage' : '扫码登录'}</button>
      `;
    } else {
      actionBtns = q.logged_in
        ? `<button type="button" class="soft-btn is-sm" data-pty-usage="${escapeHtml(q.engine)}">打开终端</button>`
        : `<button type="button" class="soft-btn is-sm" data-login-engine="${escapeHtml(q.engine)}">一键登录</button>`;
    }

    // 多账号场景：卡头只保留引擎与当前账号，窗口明细统一由折叠子列表呈现。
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
      return `
        <div class="quota-card">
          <div class="quota-head">
            <div class="quota-brand">
              <span class="provider-dot">${iconSvg}</span>
              <span>${escapeHtml(cleanEngineTitle(q.engine))}</span>
              <span class="plan-pill mono">共 ${multi.list.length} 个账号</span>
              ${headerAcctLabel ? `<span style="font-size:11.5px;font-weight:400;color:var(--ink-3);" class="mono">${escapeHtml(headerAcctLabel)}</span>` : ''}
            </div>
            <div class="quota-actions">${actionBtns}${manageAcctBtn}</div>
          </div>
          ${q.engine === 'agy' && q.stale && q.error ? `<div class="quota-note" style="color:var(--warn);">${q.updated_at ? '本次刷新未取到有效额度，以下为 ' + escapeHtml(fmtMsgTime(q.updated_at)) + ' 的上次查询结果' : '本次刷新未取到有效额度，且暂无历史成功数据'}${q.error ? '。原因：' + escapeHtml(q.error) : ''}</div>` : ''}
          ${renderMultiAccountQuotaSublist(q)}
          ${localStrip}
        </div>
      `;
    }

    return `
      <div class="quota-card">
        <div class="quota-head">
          <div class="quota-brand">
            <span class="provider-dot">${iconSvg}</span>
            <span>${escapeHtml(cleanEngineTitle(q.engine))}</span>
            ${q.plan ? `<span class="plan-pill mono">${escapeHtml(q.plan)}</span>` : `<span class="subtle-tag">${q.logged_in ? '已就绪' : '未登录'}</span>`}
            ${q.account ? `<span style="font-size:11.5px;font-weight:400;color:var(--ink-3);" class="mono">${escapeHtml(q.account)}</span>` : ''}
          </div>
          <div class="quota-actions">${actionBtns}${manageAcctBtn}</div>
        </div>
        ${q.engine === 'agy' && q.stale && q.error ? `<div class="quota-note" style="color:var(--warn);">${q.updated_at ? '本次刷新未取到有效额度，以下为 ' + escapeHtml(fmtMsgTime(q.updated_at)) + ' 的上次查询结果' : '本次刷新未取到有效额度，且暂无历史成功数据'}${q.error ? '。原因：' + escapeHtml(q.error) : ''}</div>` : ''}
        ${queriedModelBadge(q)}
        ${winHtml}
        ${renderCardForecastStrip(q, state.usageCache)}
        ${q.credits ? `<div class="quota-note mono">Credits 余额: ${escapeHtml(q.credits)}</div>` : ''}
        ${noteText && !(q.engine === 'agy' && q.stale && q.error) ? `<div class="quota-note"${noteTitle}>${escapeHtml(noteText)}</div>` : ''}
        ${renderMultiAccountQuotaSublist(q)}
        ${localStrip}
      </div>
    `;
  }

  let usageFeedback = null;

  let agyQuery = null;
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
  function redrawUsageView() {
    const body = usageBody();
    if (!body) return;
    // 重绘前记录滚动与折叠状态，切换窗口后原样恢复。
    const prevScrollTop = typeof body.scrollTop === 'number' ? body.scrollTop : null;
    const billOpen = Boolean(body.querySelector?.('details.usage-bill-details')?.open);
    const unauthOpen = Boolean(body.querySelector?.('details.usage-unauth-group')?.open);
    // 静默刷新沿用同一表单，保留草稿、焦点及正在提交的状态。
    const panel = body.querySelector?.('.budget-panel'), active = document.activeElement;
    const gatewayFocus = active?.matches?.('[data-gw-detail-close]') ? '[data-gw-detail-close]' :
      active?.matches?.('[data-gw-detail-toggle]') ? '[data-gw-detail-toggle]' : '';
    const previousNumbers = captureUsageNumbers(body);
    body.innerHTML = renderUsageSheetContent();
    syncUsageMotionNumbers(body, previousNumbers);
    syncMotionSliders();
    if (billOpen) {
      const details = body.querySelector?.('details.usage-bill-details');
      if (details) { details.open = true; details.setAttribute?.('open', ''); }
    }
    if (unauthOpen) {
      const details = body.querySelector?.('details.usage-unauth-group');
      if (details) { details.open = true; details.setAttribute?.('open', ''); }
    }
    if (prevScrollTop !== null && prevScrollTop > 0) body.scrollTop = prevScrollTop;
    const replacement = body.querySelector?.('.budget-panel');
    if (panel?.dataset?.budgetSave && replacement?.dataset?.budgetSave === panel.dataset.budgetSave) {
      replacement.replaceWith(panel);
      if (panel.contains(active)) active.focus({preventScroll:true});
    }
    if (gatewayFocus) body.querySelector(gatewayFocus)?.focus({preventScroll:true});
  }

  // 仅更新消耗统计区域，保留顶部页签栏与底部出口流量列表。
  function redrawUsageAnalyticsPane() {
    const body = usageBody();
    if (!body) return;
    if (state.usageTab !== 'analytics' || !state.usageCache) { redrawUsageView(); return; }
    const pane = body.querySelector?.('#usageAnalyticsPane');
    const isRealDom = typeof window !== 'undefined' && Boolean(window.HTMLElement && pane instanceof window.HTMLElement);
    if (!isRealDom) { redrawUsageView(); return; }
    const prevScrollTop = typeof body.scrollTop === 'number' && body.scrollTop > 0 ? body.scrollTop : 0;
    const billOpen = Boolean(pane.querySelector('details.usage-bill-details')?.open);
    const previousNumbers = captureUsageNumbers(pane);
    pane.innerHTML = renderUsageAnalyticsPane(state.usageCache);
    syncUsageMotionNumbers(pane, previousNumbers);
    syncMotionSliders();
    if (billOpen) {
      const details = pane.querySelector('details.usage-bill-details');
      if (details) { details.open = true; details.setAttribute('open', ''); }
    }
    if (prevScrollTop > 0) body.scrollTop = prevScrollTop;
  }

  // 提取轻量统计特征，用于识别后台 SWR 的无变化响应。
  function usageAnalyticsSignature(an) {
    if (!an || typeof an !== 'object') return '';
    const last = Array.isArray(an.daily) ? an.daily.at(-1) : null;
    return JSON.stringify([Number(an.days || 0), an.totals || null, Array.isArray(an.daily) ? an.daily.length : 0, last?.date || '', last?.tokens || 0, last?.cost_usd || 0, Array.isArray(an.by_model) ? an.by_model.length : 0]);
  }

  function persistUsageSnapshot() {
    try { if (state.usageCache) localStorage.setItem(usageStorageKey, JSON.stringify(state.usageCache)); } catch (_) {}
  }

  function clearUsageSnapshot() {
    // 账号或授权变更时，旧的汇总与单卡请求均不得把旧账号写回。
    ++usageIdentity;
    state.acctQuotaLoading = {};
    // 渠道「查余额」的实时快照同样属于旧账，必须随快照一起清空。
    state.providerQuotaLive = {};
    ++state.usageReqSeq;
    agyQuery = null;
    state.usageCache = null;
    state.usageStale = true;
    try { localStorage.removeItem(usageStorageKey); } catch (_) {}
    redrawUsageView();
    refreshOverview();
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

  // 将 AGY 单卡查询结果写回活跃账号：多账号卡片只渲染子列表，必须同步账号级缓存。
  // 账号身份字段由本地列表维护，远端结果只覆盖配额相关字段。
  function syncAgyActiveAccountQuota(quota) {
    if (!quota || typeof quota !== 'object') return false;
    const {account_id, account_label, is_active, gateway_binding, accounts_quotas, ...fields} = quota;
    const card = agyCard(state.usageCache);
    // 活跃账号优先按 is_active 查找；标记缺失时回退卡头活跃账号或账号组当前账号。
    const activeId = card?.active_account_id || engineGroup('agy')?.active || '';
    const findActive = list => {
      if (!Array.isArray(list)) return null;
      return list.find(item => item && item.is_active)
        || (activeId ? list.find(item => item && item.account_id === activeId) : null);
    };
    const merge = list => {
      const active = findActive(list);
      if (!active) return false;
      Object.assign(active, fields, {
        account_id: active.account_id,
        account_label: active.account_label,
        is_active: active.is_active,
        gateway_binding: active.gateway_binding,
      });
      return true;
    };
    const cardSynced = card ? merge(card.accounts_quotas) : false;
    const bucket = state.accountQuotas?.agy;
    const bucketSynced = bucket ? merge(bucket.accounts) : false;
    if (cardSynced || bucketSynced) {
      const nextRevision = ++accountQuotaRevision;
      // 汇总响应按 revision 判断本地账号缓存是否更新，写回后必须抬高版本号。
      if (bucket) {
        bucket.revision = nextRevision;
        bucket.ts = Date.now();
      }
    }
    return cardSynced || bucketSynced;
  }

  function applyUsageSummary(data, revision, acctRev) {
    if (data.timezone) state.timezone = data.timezone;
    for (const q of data.quotas || []) {
      const local = state.accountQuotas[q.engine];
      if (local?.revision > acctRev) mergeAccountQuotaCard(q, local.accounts);
      // 空账号列表不能覆盖本地缓存，否则多账号子列表会在汇总返回后瞬间缩回单账号。
      else if (local && Array.isArray(q.accounts_quotas) && q.accounts_quotas.length) local.accounts = q.accounts_quotas;
    }
    syncProviderQuotaLive(data.custom_providers);
    // 较早发出的汇总可能带回旧快照；保留请求期间完成的单卡查询结果。
    const card = agyCard(data);
    const current = agyCard(state.usageCache);
    // 请求期间已完成多账号刷新时，上面的 mergeAccountQuotaCard 已把最新账号数据合并到 card，
    // 不再用可能更旧的 current 覆盖，避免刚合并好的 accounts_quotas 回退。
    if (revision !== agyRevision && card?.logged_in && current && !(state.accountQuotas?.agy?.revision > acctRev)) {
      Object.assign(card, current);
    }
    mergeUsageAnalyticsByDays(state.usageCache, data);
    state.usageCache = data;
    usageSummaryCheckedAt = Date.now();
    state.usageStale = false;
    persistUsageSnapshot();
  }

  function redrawAgyQuota() {
    if (state.usageTab === 'quotas') redrawUsageView();
  }

  // 只提交符合后端契约的模型标识；其他引擎使用上次的 AGY 选择。
  function selectedAgyQueryModel(){
    const selected=(state.selectedEngine==='agy'&&state.selectedModel)||state.uiPrefs?.engine_models?.agy?.model;
    const model=typeof selected==='string'?selected.trim():'';
    return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(model)?model:'';
  }
  function queriedModelBadge(quota){return quota.engine==='agy'&&quota.queried_model?`<small class="quota-note">查询模型：${escapeHtml(quota.queried_model)}</small>`:'';}
  function queryAgyQuota() {
    if (agyQuery) return agyQuery;
    const revision=usageIdentity;
    const model=selectedAgyQueryModel();
    agyQuery = apiFetch('/api/usage/agy-query', {method: 'POST', silent:true, ...(model?{body:JSON.stringify({model})}:{})}).then(res => {
      if(revision!==usageIdentity)return false;
      if (!res.quota) throw new Error(res.error || '未收到配额数据');
      const card = agyCard(state.usageCache);
      // 单卡结果同时写回卡头与多账号子列表的活跃账号，保证两种布局立即同步。
      const quota = {...res.quota, queried_model:res.queried_model??res.quota.queried_model};
      if (card) Object.assign(card, quota);
      syncAgyActiveAccountQuota(quota);
      return Boolean(res.ok);
    }).catch(err => {
      if(revision!==usageIdentity)return false;
      const card = agyCard(state.usageCache);
      const failed = {stale: true, error: err.message || '反重力额度查询失败'};
      if (card) Object.assign(card, failed);
      syncAgyActiveAccountQuota(failed);
      return false;
    }).finally(() => {
      if(revision!==usageIdentity)return;
      agyRevision++;
      agyQuery = null;
      // 抽屉按快照引用跳过重复绘制，单卡原位合并后也要通知抽屉。
      if (state.usageCache) state.usageCache = {...state.usageCache};
      persistUsageSnapshot();
      redrawAgyQuota();
      refreshOverview();
    });
    redrawAgyQuota();
    return agyQuery;
  }

  function usageRefreshButton() {
    const phase = usageFeedback?.seq === state.usageReqSeq ? usageFeedback.phase : '';
    const busy = phase === 'busy';
    const label = busy ? '刷新中' : phase === 'done' ? '✓ 刷新完成' : phase === 'error' ? '刷新失败，重试' : '↻ 刷新';
    const tone = phase ? ` is-phase-${phase}` : '';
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
      const btn = $('refreshUsageBtn');
      if (btn) btn.outerHTML = usageRefreshButton();
    };
    update();
    setTimeout(() => {
      if (usageFeedback !== feedback) return;
      usageFeedback = null;
      update();
    }, 2000);
  }

  function renderUsageSheetContent() {
    const tabNav = `
      <div class="usage-top-row">
        <div class="seg-tabs is-two" style="flex:1;">
          <button type="button" class="seg-tab ${state.usageTab === 'quotas' ? 'is-active' : ''}" data-usage-tab="quotas">额度与余额</button>
          <button type="button" class="seg-tab ${state.usageTab === 'analytics' ? 'is-active' : ''}" data-usage-tab="analytics">消耗统计</button>
        </div>
        ${state.usageTab !== 'custom' ? usageRefreshButton() : ''}
      </div>
    `;

    if (state.usageTab === 'custom') {
      return `${tabNav}${renderCustomProvidersPane()}`;
    }

    const data = state.usageCache;
    if (!data) {
      return `${tabNav}<div style="padding:24px;text-align:center;color:var(--ink-3);">正在读取配额、积分与统计数据…</div>`;
    }

    if (state.usageTab === 'quotas') {
      const uninstalledEngines = new Set((state.engines || []).filter((e) => e && e.installed === false).map((e) => e.id));
      const allQuotas = (data.quotas || []).filter((q) => {
        if (!q) return false;
        const uninstalled = q.installed === false || uninstalledEngines.has(q.engine);
        return !uninstalled || q.logged_in === true || q.is_gateway_binding === true;
      });
      const an = data.analytics || {};
      const activeEngines = new Set([
        ...(an.by_engine || []).filter((x) => Number(x.turns || 0) > 0).map((x) => x.engine),
        ...Object.entries(an.all_time_by_engine || {}).filter(([, v]) => Number(v?.turns || 0) > 0).map(([k]) => k),
      ]);
      const primary = allQuotas.filter((q) => q.logged_in || activeEngines.has(q.engine));
      const idle = allQuotas.filter((q) => !q.logged_in && !activeEngines.has(q.engine));
      const providers = (data.custom_providers || state.customProviders || []).filter(p => p && p.has_key);
      const {byProvider, mergedEngines} = collectMountedEnginesByProvider(allQuotas, providers);
      // 单账号挂载的引擎已聚合进渠道卡，原生分组不再重复绘制。
      const nativePrimary = primary.filter(q => !mergedEngines.has(q.engine));
      const monitoredCount = providers.filter(p => providerEffectiveRemoteQuota(p).enabled || usageProviderSnapshot(p.id)).length;
      let warnCount = 0, hasExhausted = false;
      for (const p of providers) {
        const b = p.budget || {};
        const live = usageProviderSnapshot(p.id);
        const exhausted = b.exhausted === true;
        const localHigh = positive(b.daily_used_pct) >= 80 || positive(b.total_used_pct) >= 80;
        const remoteLow = live?.ok === true && !live.unlimited && Number.isFinite(Number(live.remaining_pct)) && Number(live.remaining_pct) < 20;
        if (exhausted || localHigh || remoteLow) {
          warnCount += 1;
          if (exhausted) hasExhausted = true;
        }
      }
      const summaryStrip = `<div class="usage-summary-strip"><span class="usage-summary-pill">官方订阅 ${nativePrimary.filter(q => q.logged_in).length} 已就绪</span><span class="usage-summary-pill">API 渠道 ${providers.length} 个</span><span class="usage-summary-pill">余额监控 ${monitoredCount} 个</span>${warnCount ? `<span class="usage-summary-pill ${hasExhausted ? 'is-err' : 'is-warn'}">需关注 ${warnCount} 项</span>` : ''}</div>`;
      const nativeSection = nativePrimary.length
        ? `<section class="usage-group" aria-label="官方订阅配额"><div class="usage-sec-head"><h4>官方订阅配额</h4><small>5h / 周 / 月窗口与积分</small></div>${nativePrimary.map((q) => renderQuotaCard(q)).join('')}</section>`
        : '';
      const idleHtml = idle.length
        ? `<details class="usage-unauth-group"><summary><span>未登录服务</span><span class="subtle-tag">${idle.length} 个未授权</span></summary><div class="usage-unauth-list">${idle.map((q) => renderQuotaCard(q)).join('')}</div></details>`
        : '';
      return `${tabNav}${summaryStrip}${nativeSection}${renderProviderBudgets(data.custom_providers || state.customProviders, '', byProvider)}${renderGatewayUsageCards(data.gateways)}${idleHtml}`;
    }

    const exitRows = (data.exit_traffic || []).map((ex) => {
      const totalBytes = Number(ex.tx_bytes || 0) + Number(ex.rx_bytes || 0);
      return `
        <div class="share-row">
          <div class="share-top">
            <span class="share-label"><span class="live-dot ${ex.ok ? 'is-ok' : 'is-err'}" style="display:inline-block;margin-right:6px;"></span>${escapeHtml(ex.name)} ${ex.ip ? `<span class="mono" style="color:var(--ink-3);font-size:11.5px;">(${escapeHtml(ex.ip)})</span>` : ''}</span>
            <span class="share-val">${fmtBytes(totalBytes)} (${ex.total_conns || 0} 连)</span>
          </div>
        </div>
      `;
    }).join('');

    return `
      ${tabNav}
      <div id="usageAnalyticsPane">${renderUsageAnalyticsPane(data)}</div>
      ${exitRows ? `<section class="chart-card usage-exit-card"><div class="breakdown-sec-title"><span>本地防漏出口网关累计流量</span></div>${exitRows}</section>` : ''}
    `;
  }

  function renderUsageAnalyticsPane(data) {
    const an = data.analytics || {};
    const tot = an.totals || {};
    const daily = an.daily || [];
    const days = Number(an.days || state.usageDays || 7);

    return `
      <div class="kpi-grid-3 usage-summary-kpis">
        <div class="kpi-box">
          <div class="kpi-label">${days}天总 Tokens</div>
          <div class="kpi-val">${fmtTokens(tot.total_tokens || 0)}</div>
          <div class="kpi-sub"><span>今日 ${fmtTokens(tot.today_tokens || 0)}</span>${renderUsageDeltaPill(daily, 'tokens')}</div>
        </div>
        <div class="kpi-box">
          <div class="kpi-label">缓存命中率</div>
          <div class="kpi-val">${tot.cache_hit_pct || 0}%</div>
          <div class="kpi-sub">命中 ${fmtTokens(tot.cached_tokens || 0)}</div>
        </div>
        <div class="kpi-box">
          <div class="kpi-label">等效 API 价值</div>
          <div class="kpi-val">${fmtUsd(tot.cost_usd || 0)}</div>
          <div class="kpi-sub">共 ${tot.turns || 0} 轮回复</div>
        </div>
      </div>

      <div class="chart-card usage-trend-card">
        <div class="chart-head">
          <div class="chart-head-left"><strong>每日用量趋势</strong><span class="usage-badge usage-head-scope">全引擎</span></div>
          <div class="chart-head-controls">
            <div class="effort-pills is-seg-group">
              <button type="button" class="mini-seg ${state.usageDays === 7 ? 'is-active' : ''}" data-usage-days="7" aria-pressed="${state.usageDays === 7}">7天</button>
              <button type="button" class="mini-seg ${state.usageDays === 30 ? 'is-active' : ''}" data-usage-days="30" aria-pressed="${state.usageDays === 30}">30天</button>
            </div>
          </div>
        </div>
        ${renderTrendSvg(daily)}
        ${renderTrendPanel(daily, tot, days)}
      </div>

      <div id="usageScopeDetails">${renderUsageScopeDetails(an, data.by_model)}</div>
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
    const fetchNeeded = !state.usageCache || state.usageStale || forceRefresh || forceQuota || state.usageCache.analytics?.days !== days;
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
      if (agyCount > 1 && typeof loadEngineAccountQuotas === 'function') {
        const anyLoggedIn = (Array.isArray(agy?.accounts_quotas) && agy.accounts_quotas.some(item => item?.logged_in))
          || (Array.isArray(state.accountQuotas?.agy?.accounts) && state.accountQuotas.agy.accounts.some(item => item?.logged_in));
        if (anyLoggedIn || agy?.logged_in) {
          startedAgy = true;
          // 静默并发强刷全部账号，不阻塞汇总请求收尾与顶部按钮状态。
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
        if (seq !== state.usageReqSeq) return false;
        if (budgetRev !== providerBudgetRevision) res.custom_providers = state.customProviders;
        if (parallelStats) {
          const stats = {analytics:res.analytics, exit_traffic:res.exit_traffic, custom_providers:res.custom_providers};
          active.stats = stats;
          if (state.usageCache) {
            const nextCache = {...state.usageCache, ...stats};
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
        phase = 'done';
        return true;
      } catch (err) {
        if (seq === state.usageReqSeq && usageVisible() && state.usageTab !== 'custom' && !state.usageCache) {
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
    const phases=Object.fromEntries(phaseKeys.map(key=>[key,{tokens:0,cost_usd:0,estimated:false}]));
    const turns=messages.filter(m=>m.role==='assistant').map((m,index)=>{
      const sm=ensureStageMetrics(m),key=JSON.stringify([m.engine,m.model]);
      for(const phase of phaseKeys){const total=phases[phase],part=sm.phases[phase];total.tokens+=part.tokens;total.cost_usd+=part.cost_usd;total.estimated ||= part.estimated;}
      if(!groups.has(key))groups.set(key,{engine:m.engine,model:m.model,pricing:sm.pricing,cost_known:true,turns:0,input_tokens:0,cached_tokens:0,output_tokens:0,cost_usd:0});
      const group=groups.get(key); group.turns++;group.cost_known &&= sm.cost_known;
      for(const field of ['input_tokens','cached_tokens','output_tokens','cost_usd'])group[field]+=sm[field];
      return {no:index+1,time:fmtMsgTime(m.created_at),model:m.model||cleanEngineTitle(m.engine)||'默认',duration:m.duration_ms?fmtDuration(m.duration_ms):'',source:usageLabel(sm),phases:sm.phases,cost:sm.cost_usd,known:sm.cost_known};
    });
    const panel=(title,html)=>`<section class="chart-card"><h4>${title}</h4>${html}</section>`;
    openSheet('当前会话上下文与账单',`<div class="kpi-grid-3">${[['当前上下文',ctx.activeUsed==null?'占用未知':fmtTokens(ctx.activeUsed)+(ctx.win.known?' / '+fmtWindowTokens(ctx.ctxLimit):'')+' · '+ctx.win.label],['窗口占用比',ctx.pct==null?'未知':ctx.pct.toFixed(1)+'%'],['本会话费用（参考费率估算）',costLabel(ctx.totalCost,ctx.costKnown)]].map(([label,value])=>`<div class="kpi-box"><div class="kpi-label">${label}</div><div class="kpi-val is-compact mono">${value}</div></div>`).join('')}</div><p class="quota-note">当前上下文优先按末步请求计算；下方为全会话累计消耗。</p>${panel('四阶段累计用量与费用',stageGrid(phases,ctx.costKnown))}${panel('按模型分类计费账单',modelBill(groups.values()))}${panel('逐轮阶段明细',turnBill(turns))}`,true);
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

