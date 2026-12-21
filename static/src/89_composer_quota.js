/*
 * 输入框配额胶囊：只依赖现有页面与用量缓存，不修改其他前端模块。
 * 所有窗口均沿用用量页“已用百分比”口径，余量统一按 100 - used_pct 计算。
 */
(function installComposerQuota(root) {
  'use strict';

  // 仅为旧缓存/精简夹具保留能力兜底；正常路径由后端 engine_ui_meta 驱动，新增引擎无需改此表。
  const LEGACY_QUOTA_CAPABILITIES = {
    codex: { composer_quota_supported: true, quota_display_mode: 'windows', quota_model_group_mode: 'none', supports_remote_balance: true },
    agy: { composer_quota_supported: true, quota_display_mode: 'windows', quota_model_group_mode: 'agy_family', supports_remote_balance: false },
    claude: { composer_quota_supported: true, quota_display_mode: 'windows', quota_model_group_mode: 'none', supports_remote_balance: true },
    droid: { composer_quota_supported: true, quota_display_mode: 'windows', quota_model_group_mode: 'none', supports_remote_balance: true },
    kimi: { composer_quota_supported: true, quota_display_mode: 'windows', quota_model_group_mode: 'none', supports_remote_balance: false },
    glm: { composer_quota_supported: true, quota_display_mode: 'windows', quota_model_group_mode: 'none', supports_remote_balance: false },
    muse: { composer_quota_supported: true, quota_display_mode: 'windows', quota_model_group_mode: 'none', supports_remote_balance: false },
    workbuddy: { composer_quota_supported: true, quota_display_mode: 'credits', quota_model_group_mode: 'none', supports_remote_balance: false },
    workbuddy_intl: { composer_quota_supported: true, quota_display_mode: 'credits', quota_model_group_mode: 'none', supports_remote_balance: false },
    pi: { composer_quota_supported: true, quota_display_mode: 'remote_balance', quota_model_group_mode: 'none', supports_remote_balance: true },
    deepseek: { composer_quota_supported: true, quota_display_mode: 'remote_balance', quota_model_group_mode: 'none', supports_remote_balance: true },
  };
  const DEFAULT_QUOTA_CAPABILITIES = { composer_quota_supported: false, quota_display_mode: 'none', quota_model_group_mode: 'none', supports_remote_balance: false };
  const ENGINE_NAMES = {
    codex: 'Codex', agy: 'Antigravity', claude: 'Claude', droid: 'Droid',
    kimi: 'Kimi', glm: 'GLM', workbuddy: 'WorkBuddy', workbuddy_intl: 'WorkBuddy 国际站',
    pi: 'Pi', deepseek: 'DeepSeek',
  };
  const RESET_KEYS = ['resets_at', 'reset_at', 'reset_time', 'reset_at_iso', 'reset_timestamp', 'reset_epoch'];
  // 电池电芯矩形的最大可用宽度，与 #quotaBatteryFill 的满电宽度保持一致。
  const MAX_BATTERY_FILL = 10.9;
  const previous = root.CrewDeckComposerQuota;
  if (previous && typeof previous.unmount === 'function') previous.unmount();

  let installed = false;
  let countdownTimer = null;
  let observer = null;
  let pendingSync = null;
  let busy = false;
  let lastSignature = '';
  let lastPopupSignature = '';
  let current = null;
  let wrappedHandler = null;
  let returnToMobileComposer = false;

  function domDocument() {
    return (root && root.document) || (typeof document !== 'undefined' ? document : null);
  }
  function byId(id) {
    const doc = domDocument();
    return doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
  }
  function num(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string' || !value.trim()) return null;
    const n = Number(value.replace(/,/g, '').trim());
    return Number.isFinite(n) ? n : null;
  }
  function clamp(value) { return Math.min(100, Math.max(0, Number(value) || 0)); }
  function pctText(value) {
    const n = clamp(value);
    return Number.isInteger(n) ? String(n) : n.toFixed(1);
  }
  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }
  // 与用量页一致：秒 / 毫秒时间戳、ISO 时间和大于 2000 年的日期才有效。
  function timestamp(value) {
    if (value == null || value === '') return null;
    const text = String(value).trim();
    let ms = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
    if (!Number.isFinite(ms) && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)) ms = Date.parse(text);
    if (Number.isFinite(ms) && ms < 1e11) ms *= 1000;
    return Number.isFinite(ms) && ms >= Date.UTC(2000, 0, 1) ? ms : null;
  }
  function resetTimestamp(win) {
    for (const key of RESET_KEYS) {
      const ms = timestamp(win?.[key]);
      if (ms !== null && ms > Date.now()) return ms;
    }
    return null;
  }
  function countdown(ms, now = Date.now()) {
    if (!Number.isFinite(ms) || ms <= now) return '已到';
    const mins = Math.max(1, Math.ceil((ms - now) / 60000));
    if (mins >= 1440) return `${Math.floor(mins / 1440)}d ${Math.floor(mins % 1440 / 60)}h`;
    if (mins >= 60) return `${Math.floor(mins / 60)}h ${mins % 60}m`;
    return `${mins}m`;
  }
  // 东八区固定时区，不随浏览器本地时区漂移。
  function eastEightClock(ms) {
    const d = new Date(ms + 8 * 3600000);
    const pad = n => String(n).padStart(2, '0');
    const now = new Date(Date.now() + 8 * 3600000);
    const sameDay = d.getUTCFullYear() === now.getUTCFullYear() && d.getUTCMonth() === now.getUTCMonth() && d.getUTCDate() === now.getUTCDate();
    const clock = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
    return { text: sameDay ? `今日 ${clock}` : `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${clock}`, full: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${clock}` };
  }
  function formatReset(win, now = Date.now()) {
    const ms = resetTimestamp(win);
    if (ms === null) {
      const text = String(win?.reset_text || '').trim();
      return text && !/暂未提供/.test(text) ? { text: text, full: text } : { text: '', full: '' };
    }
    const clock = eastEightClock(ms);
    return { text: `${countdown(ms, now)} 后重置 · ${clock.text}`, full: `东八区 ${clock.full}` };
  }
  function toneFor(remaining, longCycle, credits) {
    if (remaining <= 0) return 'is-danger';
    if ((!longCycle && remaining < 20) || (longCycle && !credits && remaining <= 10)) return 'is-warn';
    return 'is-ok';
  }
  function longCycle(win) {
    const raw = `${win?.window || ''} ${win?.kind || ''} ${win?.label || ''}`;
    return /month|weekly|week|月度|每月|每周|按月|周限额|周额度|周配额|累计|total/i.test(raw);
  }
  function remaining(win) {
    if (num(win?.used_pct) !== null) return clamp(100 - num(win.used_pct));
    const total = num(win?.total), left = num(win?.remaining);
    return total !== null && total > 0 && left !== null ? clamp(left * 100 / total) : null;
  }
  function hasPeriod(value) {
    return /5\s*h|5\s*小时|weekly|7\s*d|7\s*天|周|month|月|daily|24\s*h|日/i.test(String(value || ''));
  }
  function chipPeriod(win) {
    const raw = `${win?.window || ''} ${win?.label || ''}`;
    if (win?.window === '5h' || /5\s*h|5\s*小时/i.test(raw)) return '5h';
    if (/weekly|7\s*d|7\s*天|周/i.test(raw)) return '周';
    if (/month|月/i.test(raw)) return '月';
    if (/daily|24\s*h|日/i.test(raw)) return '日';
    return '';
  }
  function compactLabel(label) {
    // 只归一化分隔符；已含周期语义的原始标题原样保留，避免语义被压缩或重复追加。
    return String(label || '').replace(/\s*[·•]\s*/g, ' · ').replace(/^[·•]\s*|[·•]\s*$/g, '');
  }
  function modelGroup(model) {
    const low = String(model || '').toLowerCase();
    if (/gemini/.test(low)) return 'gemini';
    if (/claude/.test(low)) return 'claude';
    if (/gpt|^o[134](?:-|$)/.test(low)) return 'gpt';
    return '';
  }
  function normalizeWindows(windows, groupMode) {
    const list = Array.isArray(windows) ? windows.filter(Boolean) : [];
    if (groupMode !== 'agy_family') return list.slice();
    return list.map(win => {
      const title = { '5h': '5 小时', weekly: '周额度' }[win.window];
      if (!title) return win;
      const group = String(win.label || '').replace(/(?:\s*[·•]\s*|\s+)(?:5h|weekly)\s*$/i, '').trim();
      return { ...win, label: group && !hasPeriod(group) ? `${group} · ${title}` : group || title };
    }).sort((a, b) => Number(b.window === '5h') - Number(a.window === '5h'));
  }
  function isCustom(engine, session) {
    if (/^custom(?:_|$)/i.test(engine)) return true;
    if (!session || typeof session !== 'object') return false;
    // provider_id 本身既可表示原生引擎的网关绑定，也可出现在旧自定义会话中；
    // 只有显式自定义标记才隐藏，不能把 Pi/DeepSeek/Codex 的渠道绑定误判为自定义引擎。
    if (session.is_custom || session.is_custom_provider || session.custom_provider) return true;
    const provider = session.provider || session.customProvider;
    if (provider && typeof provider === 'object') {
      if (provider.is_custom || provider.is_custom_provider || provider.type === 'custom' || provider.source === 'custom') return true;
    }
    return false;
  }
  function metaRecord(value, engine) {
    if (Array.isArray(value)) return value.find(row => row && String(row.id || row.engine || '').trim() === engine) || null;
    if (!value || typeof value !== 'object') return null;
    return value[engine] || null;
  }
  function capabilitiesFor(st, engine, pc, thread) {
    const key = String(engine || '').trim().toLowerCase();
    const fallback = LEGACY_QUOTA_CAPABILITIES[key] || DEFAULT_QUOTA_CAPABILITIES;
    const result = { ...fallback };
    const sources = [
      metaRecord(st?.engineMeta, key),
      metaRecord(st?.bootstrap?.engine_ui_meta, key),
      metaRecord(st?.engines, key),
      pc?.engine_spec || pc?.engineSpec,
      thread?.engine_spec || thread?.engineSpec,
    ];
    const seen = new Set();
    for (let i = sources.length - 1; i >= 0; i--) {
      const source = sources[i];
      if (!source || typeof source !== 'object' || seen.has(source)) continue;
      seen.add(source);
      const meta = source.ui_capabilities && typeof source.ui_capabilities === 'object' ? { ...source, ...source.ui_capabilities } : source;
      if (typeof meta.composer_quota_supported === 'boolean') result.composer_quota_supported = meta.composer_quota_supported;
      if (['windows', 'credits', 'remote_balance', 'none'].includes(meta.quota_display_mode)) result.quota_display_mode = meta.quota_display_mode;
      if (['agy_family', 'none'].includes(meta.quota_model_group_mode)) result.quota_model_group_mode = meta.quota_model_group_mode;
      if (typeof meta.supports_remote_balance === 'boolean') result.supports_remote_balance = meta.supports_remote_balance;
      if (meta.display_label || meta.short_label || meta.name) result.display_label = meta.display_label || meta.short_label || meta.name;
    }
    return result;
  }
  function engineLabel(ctx) {
    return ctx?.capabilities?.display_label || ENGINE_NAMES[ctx?.engine] || ctx?.engine || '';
  }
  function accountMatches(account, id) {
    return String(account || '') !== '' && String(account) === String(id || '');
  }
  // 账号卡片优先；本地分账号缓存与主卡片互为兜底，避免旧汇总覆盖新查询。
  function selectAccount(card, state, engine, account) {
    const local = state?.accountQuotas?.[engine]?.accounts;
    const list = Array.isArray(card?.accounts_quotas) && card.accounts_quotas.length
      ? card.accounts_quotas : Array.isArray(local) ? local : [];
    if (!list.length) return card || {};
    const selected = list.find(row => accountMatches(account, row.account_id || row.account))
      || list.find(row => row.is_active)
      || list.find(row => accountMatches(card?.active_account_id, row.account_id || row.account))
      || card;
    return selected && typeof selected === 'object' ? selected : card || {};
  }
  // 冷却条目的模型桶规则与后端 modules/account_failover.py 的 engine 策略对齐。
  function lowerText(value) {
    return String(value ?? '').trim().toLowerCase();
  }
  // AGY 双组：Claude/GPT 归 claude_gpt，Gemini 与空模型归 gemini，其余按 all 兜底。
  function agyBucketFor(model) {
    const low = lowerText(model);
    if (!low) return 'gemini';
    if (['claude', 'gpt', 'o1', 'o3', 'o4'].some(tag => low.includes(tag))) return 'claude_gpt';
    if (low.includes('gemini')) return 'gemini';
    return 'all';
  }
  // Claude 按 opus / sonnet 模型族分组，其余模型按规范化后的完整模型名精确比较。
  function claudeBucketFor(model) {
    const low = lowerText(model);
    if (!low) return '';
    const base = low.includes('/') ? low.slice(low.lastIndexOf('/') + 1) : low;
    if (base.includes('opus')) return 'opus';
    if (base.includes('sonnet')) return 'sonnet';
    return base;
  }
  // 判断一条冷却是否阻塞当前所选模型；整号冷却阻塞所有模型，模型级冷却只命中同桶/同模型。
  function cooldownMatchesCurrentModel(cd, engine, currentModel) {
    if (!cd) return false;
    const scope = lowerText(cd.scope);
    if (scope === 'credits') return false;
    // 显式整号冷却阻塞所有模型。
    if (scope === 'account') return true;
    const bucket = lowerText(cd.bucket);
    const cdModel = String(cd.model ?? '').trim();
    const model = String(currentModel ?? '').trim();
    // 兜底兼容旧整号条目：缺省 scope、无模型且桶为空或 all。
    if (!scope && (!bucket || bucket === 'all') && !cdModel) return true;
    // 未选模型时，只有确定属于整号冷却才阻塞；带明确模型或非 all 桶的归入其他冷却。
    if (!model) return false;
    const eng = lowerText(engine);
    const currentLow = lowerText(model);
    if (eng === 'agy') {
      const target = agyBucketFor(model);
      // 桶为 all 但带 model 的历史条目按 model 推导实际模型组。
      const cdBucket = bucket && bucket !== 'all' ? bucket : (cdModel ? agyBucketFor(cdModel) : bucket);
      return Boolean(cdBucket) && cdBucket === target;
    }
    if (eng === 'claude') {
      const target = claudeBucketFor(model);
      let cdBucket = '';
      if (bucket && bucket !== 'all') cdBucket = bucket;
      else if (cdModel) cdBucket = claudeBucketFor(cdModel);
      else cdBucket = bucket;
      return Boolean(cdBucket) && cdBucket === target;
    }
    // 其他引擎（workbuddy / codex / droid / pi 等）按模型名或非 all 桶大小写不敏感匹配。
    const modelMatches = Boolean(cdModel) && lowerText(cdModel) === currentLow;
    const bucketMatches = Boolean(bucket) && bucket !== 'all' && bucket === currentLow;
    return modelMatches || bucketMatches;
  }
  // 判断冷却项是否为整号级（scope=account 或旧整号兜底条目）。
  function cooldownIsAccountWide(item) {
    if (!item) return false;
    if (typeof item.accountWide === 'boolean') return item.accountWide;
    const cd = item.raw || item;
    const scope = lowerText(cd.scope);
    if (scope === 'credits') return false;
    if (scope === 'account') return true;
    if (scope === 'model') return false;
    const bucket = lowerText(cd.bucket);
    return (!bucket || bucket === 'all') && !String(cd.model ?? '').trim();
  }
  function cooldownFor(state, engine, account, source, model) {
    const blocking = [];
    const others = [];
    const seenOthers = new Set();
    let hasActive = false;
    const activeCooldowns = Array.isArray(state?.active_cooldowns) ? state.active_cooldowns
      : Array.isArray(state?.usageCache?.active_cooldowns) ? state.usageCache.active_cooldowns : [];
    for (const cd of [...(Array.isArray(source?.cooldowns) ? source.cooldowns : []), ...activeCooldowns]) {
      if (!cd) continue;
      if (lowerText(cd.scope) === 'credits' || lowerText(cd.kind) === 'credits_exhausted') continue;
      if (cd.engine && cd.engine !== engine) continue;
      if (cd.account_id && account && !accountMatches(cd.account_id, account)) continue;
      const until = timestamp(cd.until || cd.cooldown_until || cd.reset_at || cd.reset_at_iso || cd.expires_at);
      if (until !== null && until <= Date.now()) continue;
      hasActive = true;
      const item = { until, raw: cd };
      if (cooldownMatchesCurrentModel(cd, engine, model)) {
        blocking.push(item);
        continue;
      }
      // 其他模型冷却按模型/桶/作用域/到期时间去重，仅用于温和提示。
      const key = [lowerText(cd.model), lowerText(cd.bucket), lowerText(cd.scope), until ?? ''].join('|');
      if (seenOthers.has(key)) continue;
      seenOthers.add(key);
      others.push(item);
    }
    if (!hasActive && source?.rate_limited) {
      // 仅账号级限流或旧数据（无 partial 标记）才兜底合成整号冷却；
      // 明确为部分模型限流时不得把当前模型胶囊染成冷却态。
      const accountWide = source.account_rate_limited === true || source.partial_rate_limited !== true;
      const item = { until: null, raw: source, accountWide };
      if (accountWide) blocking.push(item);
      else others.push(item);
    }
    blocking.sort((a, b) => (a.until ?? Infinity) - (b.until ?? Infinity));
    others.sort((a, b) => (a.until ?? Infinity) - (b.until ?? Infinity));
    return { cooldown: blocking[0] || null, otherCooldowns: others };
  }
  function creditFields(source, card) {
    const cap = num(source?.credits_capacity ?? card?.credits_capacity);
    const available = num(source?.credits_total ?? source?.credits ?? card?.credits_total ?? card?.credits);
    const usedPct = num(source?.credits_used_pct ?? card?.credits_used_pct);
    return { cap, available, usedPct };
  }
  function creditWindow(source, card) {
    const { cap, available, usedPct } = creditFields(source, card);
    if (available === null) return null;
    const used = usedPct !== null ? usedPct : cap !== null && cap > 0 ? clamp(100 - available * 100 / cap) : null;
    return { label: '积分余额', window: 'credits', kind: 'credits', credits: true, value_text: `${available.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 积分`,
      ...(used !== null ? { used_pct: used } : {}), ...(source || card || {}) };
  }
  function freeWindow(source, card) {
    const free = source?.free_quota && typeof source.free_quota === 'object' ? source.free_quota : source;
    const src = { ...(card || {}), ...(source || {}), ...free };
    const total = num(src.limit_total ?? src.total), used = num(src.limit_used ?? src.used);
    const remain = num(src.limit_remaining ?? src.remaining);
    const usedPct = num(src.limit_used_pct ?? src.used_pct) ?? (total !== null && total > 0 && used !== null ? used * 100 / total
      : total !== null && total > 0 && remain !== null ? 100 - remain * 100 / total : null);
    if (usedPct === null && !src.reset_at && !src.reset_at_iso) return null;
    return { label: '周期额度', window: 'free_quota', kind: 'free_quota', used_pct: usedPct, ...src };
  }
  function buildWindows(engine, source, card, model, capabilities) {
    let windows = normalizeWindows(source?.windows || card?.windows, capabilities?.quota_model_group_mode);
    const mode = source?.display_mode || source?.billing_mode || source?.quota_mode || card?.display_mode || card?.billing_mode || card?.quota_mode || capabilities?.quota_display_mode || '';
    const credits = creditWindow(source, card);
    if (mode === 'free_quota') {
      const free = freeWindow(source, card);
      windows = free ? [free] : windows;
    } else if (mode === 'credits') {
      windows = credits ? [credits] : windows;
    }
    const group = capabilities?.quota_model_group_mode === 'agy_family' ? modelGroup(model) : '';
    if (group && windows.some(win => /gemini|claude|gpt/i.test(`${win.label || ''} ${win.group || ''}`))) {
      windows = windows.filter(win => {
        const raw = `${win.label || ''} ${win.group || ''}`.toLowerCase();
        return group === 'gemini' ? /gemini/.test(raw) : /claude|gpt/.test(raw);
      });
    }
    return windows.map(win => ({ ...win, remaining_pct: remaining(win), credits: Boolean(win.credits || win.kind === 'credits' || win.window === 'credits') }));
  }
  function expiryInfo(source, card) {
    const direct = timestamp(source?.nearest_expire_at_iso ?? card?.nearest_expire_at_iso);
    const rows = [...(Array.isArray(source?.credit_expiries) ? source.credit_expiries : []), ...(Array.isArray(card?.credit_expiries) ? card.credit_expiries : [])]
      .map(row => ({ row, ms: timestamp(row?.expires_at_iso) })).filter(x => x.ms !== null && x.ms > Date.now()).sort((a, b) => a.ms - b.ms);
    return direct !== null && direct > Date.now() ? direct : rows[0]?.ms || null;
  }
  function remotePct(rq) {
    const direct = num(rq?.remaining_pct);
    if (direct !== null) return clamp(direct);
    const used = num(rq?.used_pct);
    if (used !== null) return clamp(100 - used);
    const total = num(rq?.total), left = num(rq?.remaining);
    return total !== null && total > 0 && left !== null ? clamp(left * 100 / total) : null;
  }
  function moneyText(rq, field) {
    const text = String(rq?.[`${field}_text`] ?? '').trim();
    if (text) return text;
    let value = num(rq?.[field]);
    if (value === null && field === 'remaining') {
      const total = num(rq?.total), used = num(rq?.used);
      if (total !== null && used !== null) value = total - used;
    }
    if (value === null) return '';
    const currency = String(rq?.currency || '').trim().toUpperCase();
    const symbol = { CNY: '¥', RMB: '¥', USD: '$', EUR: '€', GBP: '£', HKD: 'HK$', JPY: '¥' }[currency] || '';
    const amount = value.toLocaleString('en-US', { maximumFractionDigits: 2 });
    return symbol ? `${symbol}${amount}` : currency ? `${currency} ${amount}` : amount;
  }
  function remoteRemainingText(rq) {
    if (rq?.unlimited) return '不限额';
    return moneyText(rq, 'remaining') || (remotePct(rq) !== null ? `${pctText(remotePct(rq))}%` : '');
  }
  function usableRemote(rq) {
    return Boolean(rq && typeof rq === 'object' && !Array.isArray(rq) && rq.ok !== false && remoteRemainingText(rq));
  }
  function remoteUpdatedText(rq) {
    const ms = timestamp(rq?.updated_at);
    if (ms !== null) return `东八区 ${eastEightClock(ms).full}`;
    return String(rq?.updated_at || '').trim();
  }
  function remoteTone(rq) {
    if (rq?.unlimited) return 'is-ok';
    const pct = remotePct(rq);
    const raw = String(rq?.remaining_text || '').replace(/[^\d.-]/g, '');
    const amount = num(rq?.remaining) ?? num(raw);
    if ((amount !== null && amount <= 0) || (amount === null && pct !== null && pct <= 0)) return 'is-danger';
    const currency = String(rq?.currency || '').trim().toUpperCase();
    const cny = ['CNY', 'RMB'].includes(currency) || /[¥￥]/.test(String(rq?.remaining_text || ''));
    if (amount !== null && amount > 0 && (amount <= (cny ? 50 : 10) || (pct !== null && pct <= 5))) return 'is-warn';
    return 'is-ok';
  }
  function providerIdFor(source, card, st, engine, account, pc, thread) {
    const binding = st?.gatewayBindings?.[engine]?.[account];
    return String(source?.gateway_binding?.provider_id || source?.provider_id || card?.gateway_binding?.provider_id || card?.provider_id
      || binding?.provider_id || pc?.gateway_binding?.provider_id || pc?.provider_id || thread?.gateway_binding?.provider_id || thread?.provider_id || '').trim();
  }
  function resolveRemoteBalance(source, card, st, engine, account, pc, thread) {
    const pid = providerIdFor(source, card, st, engine, account, pc, thread);
    const providers = Array.isArray(st?.usageCache?.custom_providers) ? st.usageCache.custom_providers : [];
    const provider = providers.find(row => row && String(row.id) === pid) || null;
    const candidates = [
      st?.providerQuotaLive?.[pid],
      source?.remote_quota,
      card?.remote_quota,
      source?.gateway_binding?.remote_quota,
      card?.gateway_binding?.remote_quota,
      provider?.remote_quota,
    ];
    // 兼容旧卡片把余额字段平铺在账号行上的快照；普通窗口的 total/remaining 不参与推断。
    for (const row of [source, card]) {
      if (row?.remaining_text || row?.balance_only === true || row?.unlimited === true || (row?.ok === true && row?.currency)) candidates.push(row);
    }
    const remote = candidates.find(usableRemote);
    if (!remote) return null;
    return { ...remote, provider_id: pid || remote.provider_id || '', provider_name: provider?.name || source?.gateway_binding?.provider_name || source?.provider_name || '' };
  }
  // 统一上下文解析，可在调试与无浏览器单测中显式注入状态。
  function resolve(override) {
    const st = override !== undefined ? override : (typeof state !== 'undefined' ? state : root.__crewDeckState) || {};
    const pc = st.activePcSession || {};
    const thread = st.activeThread && (!st.activeThreadId || String(st.activeThread.id) === String(st.activeThreadId)) ? st.activeThread
      : st.threads?.find(row => row && row.id === st.activeThreadId) || st.currentThread || {};
    const engine = String(pc.engine || pc.preferred_engine || thread.preferred_engine || thread.engine || st.selectedEngine || '').trim();
    const custom = isCustom(engine, pc) || isCustom(engine, thread) || Boolean(st.selectedCustomProviderId);
    const capabilities = capabilitiesFor(st, engine, pc, thread);
    const supported = Boolean(engine) && !custom && capabilities.composer_quota_supported === true;
    const model = String(pc.model || pc.preferred_model || thread.preferred_model || (engine === st.selectedEngine ? st.selectedModel : '')
      || st.uiPrefs?.engine_models?.[engine]?.model || '').trim();
    const account = String(pc.preferred_account || pc.account || thread.preferred_account || (engine === st.selectedEngine && st.selectedAccountMode === 'fixed' ? st.selectedAccount : '')
      || st.engineAccounts?.[engine]?.active || '').trim();
    const card = (st.usageCache?.quotas || []).find(row => row && row.engine === engine) || null;
    const source = selectAccount(card, st, engine, account);
    const remote = supported ? resolveRemoteBalance(source, card, st, engine, account, pc, thread) : null;
    const windows = buildWindows(engine, source, card, model, capabilities);
    const cooldownCtx = cooldownFor(st, engine, account, source, model);
    const cooldown = cooldownCtx.cooldown;
    const otherCooldowns = cooldownCtx.otherCooldowns;
    const group = capabilities.quota_model_group_mode === 'agy_family' ? modelGroup(model) : '';
    const accountName = source?.account_label || source?.account || card?.account_label || card?.account || source?.account_id || card?.active_account_id || '默认账号';
    const primary = windows.find(win => win.window === '5h' || /5\s*h|5\s*小时/.test(win.label || ''))
      || windows.find(win => win.window === 'weekly' || /weekly|7\s*d|周/.test(win.label || '')) || windows[0] || null;
    const remoteOnly = capabilities.quota_display_mode === 'remote_balance';
    const hasSnapshot = Boolean(card && !card.error && (windows.length || creditFields(source, card).available !== null || remote));
    const visible = supported && (!remoteOnly || Boolean(remote));
    return { engine, supported, visible, custom, capabilities, model, account, card, source, remote, windows, cooldown, otherCooldowns, group, accountName, primary, hasSnapshot,
      groupLabel: group ? `${group === 'gpt' ? 'GPT' : group[0].toUpperCase() + group.slice(1)} 模型组` : '' };
  }
  function refreshText(win, now = Date.now()) {
    const ms = timestamp(win?.expires_at_iso ?? win?.nearest_expire_at_iso);
    return ms !== null && ms > now ? `${countdown(ms, now)} 后到期 · ${eastEightClock(ms).text}` : formatReset(win, now).text;
  }
  // 当前模型可用但同账号其他模型 429 时，仅在 title 末尾追加温和提示，不改变胶囊主文案与色调。
  function withOtherCooldownHint(title, ctx) {
    if (!Array.isArray(ctx?.otherCooldowns) || !ctx.otherCooldowns.length) return title;
    return `${title}\n其他模型 429 冷却中，当前模型仍可用`;
  }
  function chipCopy(ctx, now = Date.now()) {
    if (!ctx.supported || ctx.visible === false) return { text: '', period: '', reset: '', title: '', tone: 'is-empty', remaining: null };
    if (ctx.cooldown) {
      const until = ctx.cooldown.until;
      const text = until === null ? '冷却中' : `冷却 ${countdown(until, now)}`;
      // 区分整号冷却与仅当前模型冷却，便于用户判断切换模型是否可绕过。
      const scopeText = cooldownIsAccountWide(ctx.cooldown)
        ? '账号整号 429 冷却'
        : `当前模型${ctx.model ? ` ${ctx.model}` : ''} 429 冷却`;
      return { text, period: '', reset: '', title: `${engineLabel(ctx)} · ${scopeText}${until ? `至东八区 ${eastEightClock(until).full}` : ''}`, tone: 'is-cooldown', remaining: 0 };
    }
    if (ctx.remote) {
      const value = remoteRemainingText(ctx.remote);
      const total = moneyText(ctx.remote, 'total') || '—';
      const used = moneyText(ctx.remote, 'used') || '—';
      const updated = remoteUpdatedText(ctx.remote);
      const title = withOtherCooldownHint(`${engineLabel(ctx)} · ${ctx.accountName}${ctx.remote.provider_name ? ` · ${ctx.remote.provider_name}` : ''} · 渠道余额\n剩余：${value}\n总额：${total}\n已用：${used}${updated ? `\n更新时间：${updated}` : ''}`, ctx);
      return { text: ctx.remote.unlimited ? '不限额' : `余 ${value}`, period: '', reset: '', title, tone: remoteTone(ctx.remote), remaining: remotePct(ctx.remote) };
    }
    if (!ctx.hasSnapshot) return { text: '查配额', period: '', reset: '', title: withOtherCooldownHint(`${engineLabel(ctx)} 暂无配额快照，点击探测`, ctx), tone: 'is-empty', remaining: null };
    if (ctx.primary?.credits && ctx.primary.remaining_pct === null) {
      const value = ctx.primary.value_text || '';
      const expiry = expiryInfo(ctx.source, ctx.card);
      return { text: value, period: '', reset: expiry ? countdown(expiry, now) : '', title: withOtherCooldownHint(`${engineLabel(ctx)} · ${value}${expiry ? ` · ${eastEightClock(expiry).full} 到期` : ''}`, ctx), tone: 'is-ok', remaining: null };
    }
    const pct = ctx.primary?.remaining_pct;
    if (pct === null || pct === undefined) return { text: '查配额', period: '', reset: '', title: withOtherCooldownHint(`${engineLabel(ctx)} 暂无有效配额，点击探测`, ctx), tone: 'is-empty', remaining: null };
    const clock = refreshText(ctx.primary, now);
    const title = withOtherCooldownHint(`${engineLabel(ctx)} · ${ctx.accountName}${ctx.groupLabel ? ` · ${ctx.groupLabel}` : ''}\n${compactLabel(ctx.primary.label || ctx.primary.window)}：剩余 ${pctText(pct)}% · 已用 ${pctText(100 - pct)}%${clock ? `\n${clock}` : ''}`, ctx);
    // 正常百分比态只保留精简整数百分比短胶囊（如「79%」），周期前缀与重置倒计时留在 title / popover。
    return { text: `${Math.round(pct)}%`, period: '', reset: '', title, tone: toneFor(pct, longCycle(ctx.primary), ctx.primary.credits), remaining: pct };
  }
  function windowHtml(win, now) {
    const rem = win.remaining_pct;
    const credits = win.credits;
    const clock = refreshText(win, now);
    const expiry = credits ? expiryInfo(current?.source, current?.card) : null;
    return `<div class="quota-detail-window${win.is_primary ? ' is-primary' : ''}">
      <div class="quota-detail-window-top"><span>${escapeHtml(compactLabel(win.label || win.window || '配额'))}</span><b class="mono">${credits && win.value_text ? `${escapeHtml(win.value_text)} · ` : ''}${rem === null ? (credits && win.value_text ? '' : escapeHtml(win.value_text || '余量未知')) : `剩余 ${pctText(rem)}%`}</b></div>
      <div class="quota-detail-track" role="progressbar" aria-label="${escapeHtml(win.label || '配额')}" aria-valuenow="${rem === null ? 0 : pctText(rem)}" aria-valuemin="0" aria-valuemax="100"><i class="${rem === null ? 'is-empty' : toneFor(rem, longCycle(win), credits)}" style="width:${rem === null ? 0 : pctText(rem)}%"></i></div>
      <div class="quota-detail-window-meta"><span>${rem === null ? '暂无比例数据' : `已用 ${pctText(100 - rem)}%`}</span><span${clock ? ` title="${escapeHtml(formatReset(win).full)}"` : ''}>${escapeHtml(clock || '重置时间未知')}</span></div>
      ${credits && expiry ? `<div class="quota-detail-expiry">最近到期：东八区 ${escapeHtml(eastEightClock(expiry).full)}</div>` : ''}
    </div>`;
  }
  function remoteBalanceHtml(ctx) {
    const rq = ctx.remote;
    if (!rq) return '';
    const value = remoteRemainingText(rq);
    const total = moneyText(rq, 'total') || '—';
    const used = moneyText(rq, 'used') || '—';
    const updated = remoteUpdatedText(rq);
    const pct = remotePct(rq);
    const currency = String(rq.currency || '').trim().toUpperCase();
    const track = pct === null ? '' : `<div class="quota-detail-track" role="progressbar" aria-label="渠道余额剩余比例" aria-valuenow="${pctText(pct)}" aria-valuemin="0" aria-valuemax="100"><i class="${remoteTone(rq)}" style="width:${pctText(pct)}%"></i></div>`;
    return `<div class="quota-detail-window">
      <div class="quota-detail-window-top"><span>渠道余额${currency ? ` · ${escapeHtml(currency)}` : ''}</span><b class="mono">${rq.unlimited ? '不限额' : `余 ${escapeHtml(value)}`}</b></div>
      ${track}<div class="quota-detail-window-meta"><span>总额 ${escapeHtml(total)}</span><span>已用 ${escapeHtml(used)}</span></div>
      <div class="quota-detail-window-meta"><span>剩余 ${escapeHtml(rq.unlimited ? '不限额' : value)}</span><span>更新时间 ${escapeHtml(updated || '未知')}</span></div>
    </div>`;
  }
  function cooldownSignature(ctx) {
    const one = cd => cd ? [cd.until ?? '', cd.raw?.model || '', cd.raw?.bucket || '', cd.raw?.scope || '', cooldownIsAccountWide(cd) ? 'account' : 'model'].join(':') : '';
    return `${one(ctx.cooldown)}|${(ctx.otherCooldowns || []).map(one).join(',')}`;
  }
  function popoverHtml(ctx, now = Date.now()) {
    const names = ctx.windows.map(win => `${win.label}:${win.used_pct}:${win.reset_at}:${win.reset_at_iso}`).join('|');
    const remote = ctx.remote ? JSON.stringify([ctx.remote.remaining_text, ctx.remote.remaining, ctx.remote.used_text, ctx.remote.total_text, ctx.remote.unlimited, ctx.remote.updated_at, ctx.remote.provider_id]) : '';
    const signature = JSON.stringify([ctx.engine, ctx.accountName, ctx.groupLabel, names, remote, cooldownSignature(ctx), ctx.card?.stale, ctx.card?.error, busy, returnToMobileComposer]);
    const pop = byId('quotaPopover');
    if (pop && lastPopupSignature === signature && pop.childElementCount) { position(); return; }
    lastPopupSignature = signature;
    let cooldown = '';
    if (ctx.cooldown) {
      // 整号冷却与仅当前模型冷却使用不同标题；模型级冷却说明切到其他模型可能恢复可用。
      const strong = cooldownIsAccountWide(ctx.cooldown) ? '账号整号 429 冷却中' : `当前模型${ctx.model ? ` ${escapeHtml(ctx.model)}` : ''} 429 冷却中`;
      cooldown = `<div class="quota-detail-alert is-cooldown" role="status"><strong>${strong}</strong><span>${ctx.cooldown.until ? `${countdown(ctx.cooldown.until, now)}后恢复 · 东八区 ${escapeHtml(eastEightClock(ctx.cooldown.until).full)}` : '恢复时间待上游返回'}</span></div>`;
    } else if (Array.isArray(ctx.otherCooldowns) && ctx.otherCooldowns.length) {
      // 仅其他模型 429 时保持当前模型额度展示，用柔和提示告知其他模型冷却、当前模型可用。
      cooldown = '<div class="quota-detail-alert is-partial" role="status"><strong>其他模型 429 冷却中</strong><span>当前模型可用，下方照常展示当前模型的可用额度与积分。</span></div>';
    }
    const stale = ctx.card?.stale ? '<div class="quota-detail-alert is-stale">当前为历史快照，重置倒计时仅按快照时刻估算，请手动刷新。</div>' : '';
    const error = ctx.card?.error ? `<div class="quota-detail-alert is-stale">${escapeHtml(ctx.card.error)}</div>` : '';
    const empty = !ctx.windows.length && !ctx.remote ? '<div class="quota-detail-empty">暂无可展示的配额窗口。点击下方按钮查询最新用量。</div>' : '';
    const model = ctx.model ? `<div class="quota-detail-context">模型 ${escapeHtml(ctx.model)}${ctx.groupLabel ? ` · ${escapeHtml(ctx.groupLabel)}` : ''}</div>` : (ctx.groupLabel ? `<div class="quota-detail-context">${escapeHtml(ctx.groupLabel)}</div>` : '');
    const refreshLabel = ctx.capabilities?.quota_display_mode === 'remote_balance' ? '刷新余额' : '刷新配额';
    const liveHtml = `<span class="quota-detail-live${ctx.card?.stale ? ' is-stale' : ''}">${ctx.remote ? '渠道余额' : ctx.card?.stale ? '历史快照' : ctx.card ? '配额快照' : '待探测'}</span>`;
    const closeBtn = '<button type="button" class="overlay-close-btn dialog-close-btn" data-quota-close="1" aria-label="关闭">✕</button>';
    const navHtml = returnToMobileComposer
      ? `<div class="quota-detail-nav"><button type="button" class="overlay-back-btn" data-quota-back="1" aria-label="返回输入与工具">← 返回</button>${closeBtn}</div>`
      : '';
    const headRight = returnToMobileComposer ? liveHtml : `<div class="quota-detail-head-right">${liveHtml}${closeBtn}</div>`;
    const html = `${navHtml}<header class="quota-detail-head"><div><strong>${escapeHtml(engineLabel(ctx))}</strong><span>${escapeHtml(ctx.accountName)}</span></div>${headRight}</header>
      ${model}${cooldown}${stale}${error}${empty}<div class="quota-detail-windows">${remoteBalanceHtml(ctx)}${ctx.windows.map(win => windowHtml(win, now)).join('')}</div>
      <div class="quota-detail-actions"><button type="button" class="quota-detail-refresh" data-quota-refresh${busy ? ' disabled aria-busy="true"' : ''}>${busy ? '查询中…' : ctx.card || ctx.remote ? refreshLabel : '查询配额'}</button><button type="button" class="quota-detail-panel" data-quota-open-panel>打开用量面板</button></div>`;
    if (pop) pop.innerHTML = html;
    position();
    return html;
  }
  function position() {
    const pop = byId('quotaPopover'), chip = byId('quotaChipBtn');
    if (!pop || pop.hidden || !chip?.getBoundingClientRect) return;
    const doc = domDocument();
    const rect = chip.getBoundingClientRect();
    const vw = root.visualViewport?.width || root.innerWidth || 390, vh = root.visualViewport?.height || root.innerHeight || 844;
    const chipHidden = (Number(rect.width) || 0) === 0 && (Number(rect.height) || 0) === 0;
    // 配额胶囊在手机单行输入框中被收起时，改用输入岛或可视视口底部作为安全锚点，绝不把浮层甩到 top:12px 挡住顶栏。
    const island = chipHidden ? doc?.querySelector?.('.composer-island') : null;
    const islandRect = island?.getBoundingClientRect?.();
    const islandUsable = islandRect && ((Number(islandRect.width) || 0) > 0 || (Number(islandRect.height) || 0) > 0);
    const anchorTop = chipHidden ? (islandUsable ? islandRect.top : vh - 72) : rect.top;
    const anchorBottom = chipHidden ? (islandUsable ? islandRect.bottom : vh - 12) : rect.bottom;
    const pad = 12, gap = 7, width = Math.min(pop.offsetWidth || 340, Math.max(0, vw - pad * 2));
    const maxLeft = Math.max(pad, vw - width - pad);
    const left = vw <= 640 ? Math.max(pad, Math.round((vw - width) / 2)) : Math.max(pad, Math.min(rect.right - width, maxLeft));
    const maxHeight = Math.max(180, vh - 24);
    pop.style.width = `${width}px`;
    pop.style.maxWidth = 'calc(100vw - 24px)';
    pop.style.maxHeight = `${maxHeight}px`;
    const height = Math.min(pop.offsetHeight || 300, maxHeight);
    let top = anchorTop - height - gap;
    if (top < pad) top = chipHidden ? Math.max(pad, anchorTop - height - gap) : anchorBottom + gap;
    top = Math.max(pad, Math.min(top, Math.max(pad, vh - height - pad)));
    pop.style.left = `${Math.round((root.visualViewport?.offsetLeft || 0) + left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    pop.style.transformOrigin = top < anchorTop ? 'center bottom' : 'center top';
  }
  function renderChipText(el, copy) {
    const prefix = copy.period ? `${copy.period} ` : '';
    const doc = domDocument();
    if (!prefix || !doc?.createElement || typeof el.appendChild !== 'function') { el.textContent = copy.text; return; }
    const value = copy.text.slice(prefix.length);
    let periodEl = typeof el.querySelector === 'function' ? el.querySelector('.quota-chip-win') : null;
    if (!periodEl) {
      el.textContent = '';
      periodEl = doc.createElement('span');
      periodEl.className = 'quota-chip-win';
      el.appendChild(periodEl);
    }
    periodEl.textContent = prefix;
    const tail = el.lastChild;
    if (tail && tail !== periodEl && tail.nodeType === 3) tail.nodeValue = value;
    else el.appendChild(doc.createTextNode(value));
  }
  function chipText(copy) {
    const mobile = typeof root.matchMedia === 'function' && root.matchMedia('(max-width: 640px)').matches;
    if (!mobile) return copy.text;
    // 手机端仅留核心百分比 / 冷却时长，完整窗口名和账号仍保留在 title 中。
    if (copy.tone === 'is-cooldown') return copy.text.replace(/^冷却\s*/, '');
    // 兼容精简百分比「79%」与旧版带「余」字的「余79%」，仅提取百分比片段。
    const match = copy.text.match(/(?:余)?\d+(?:\.\d+)?%/);
    return match ? match[0] : copy.text;
  }
  function render() {
    const chip = byId('quotaChipBtn'), pop = byId('quotaPopover');
    if (!chip) return;
    current = resolve();
    chip.hidden = !current.visible;
    if (!current.visible) { close(true); return; }
    const copy = chipCopy(current);
    chip.className = `pill-trigger is-subtle mono quota-chip-btn ${copy.tone}`;
    chip.title = copy.title || `查看 ${engineLabel(current)} 配额`;
    const text = byId('quotaChipText'), reset = byId('quotaChipReset');
    if (text) renderChipText(text, copy);
    if (reset) { reset.textContent = copy.reset ? `· ${copy.reset}` : ''; reset.hidden = !copy.reset; }
    // 计算电池有效电量比例：有剩余比例时按比例取值；不限额或有效纯积分正常态视为满电；其余空态保持未知。
    let batteryPct = null;
    if (copy.remaining !== null && copy.remaining !== undefined) {
      batteryPct = Math.max(0, Math.min(100, Number(copy.remaining) || 0));
    } else if (current?.remote?.unlimited || (copy.tone === 'is-ok' && copy.text && copy.text !== '查配额')) {
      batteryPct = 100;
    }
    // 电芯宽度按比例映射到最大宽度；低电量保留最小可见宽度，空态与 0% 收为 0。
    const fillW = batteryPct === null || batteryPct <= 0
      ? 0
      : Math.max(1.4, Number((batteryPct * MAX_BATTERY_FILL / 100).toFixed(2)));
    // 严格判空兼容新旧沙箱节点：缺失时静默跳过，不因旧夹具只有圆环节点而抛错。
    const batteryFill = byId('quotaBatteryFill');
    const legacyArc = byId('quotaRingArc');
    if (batteryFill && typeof batteryFill.setAttribute === 'function') batteryFill.setAttribute('width', pctText(fillW));
    if (legacyArc && typeof legacyArc.setAttribute === 'function') legacyArc.setAttribute('stroke-dasharray', `${copy.remaining === null ? 0 : pctText(copy.remaining * 41 / 100)} 41`);
    if (typeof chip.setAttribute === 'function') chip.setAttribute('data-battery-pct', batteryPct === null ? '' : String(Math.round(batteryPct)));
    const signature = JSON.stringify([current.engine, current.account, current.model, copy.text, copy.reset, current.card?.stale, current.card?.error, current.windows.length, cooldownSignature(current), current.remote?.updated_at || '']);
    if (signature !== lastSignature) { lastSignature = signature; if (pop && !pop.hidden) popoverHtml(current); }
  }
  function syncSoon(force) {
    if (!installed || pendingSync || typeof root.setTimeout !== 'function') return;
    pendingSync = root.setTimeout(() => {
      pendingSync = null;
      const next = JSON.stringify([typeof state !== 'undefined' ? state.selectedEngine : '', typeof state !== 'undefined' ? state.selectedModel : '', typeof state !== 'undefined' ? state.selectedAccount : '',
        typeof state !== 'undefined' ? state.activeThreadId : '', typeof state !== 'undefined' ? state.activePcSessionId : '', typeof state !== 'undefined' ? state.usageCache?.quotas?.length : 0,
        typeof state !== 'undefined' ? state.providerQuotaLive : null]);
      // 只响应上下文或快照变化，不观察自己渲染出的 DOM，彻底避免观察器自触发。
      // MutationObserver 回调首参为变更记录数组（恒真），仅显式 true 才视为强制刷新，避免自触发渲染死循环。
      if (force !== true && next === lastObserved) return;
      lastObserved = next;
      render();
      if (!byId('quotaPopover')?.hidden) popoverHtml(current);
    }, 0);
  }
  let lastObserved = '';
  function observe() {
    const doc = domDocument();
    if (typeof root.MutationObserver !== 'function' || !doc?.body) return;
    observer = new root.MutationObserver(syncSoon);
    observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-pc-eng', 'data-pty-login'] });
  }
  function close(immediate, opts = null) {
    const wasReturn = returnToMobileComposer;
    returnToMobileComposer = false;
    if (!opts?.fromPop && !opts?.keepOverlayStack) {
      if (wasReturn) root.CrewDeckOverlayNav?.remove?.('mobile-composer');
      else root.CrewDeckOverlayNav?.remove?.('quota-popover');
    }
    const pop = byId('quotaPopover'), chip = byId('quotaChipBtn');
    if (pop) {
      if (!immediate && pop.classList?.contains?.('is-open') && typeof pop.classList.remove === 'function') {
        pop.classList.remove('is-open');
        pop.classList.add('is-closing');
        pop.style.pointerEvents = 'none';
        const target = pop;
        if (typeof root.setTimeout === 'function') root.setTimeout(() => { if (target.classList.contains('is-closing')) target.hidden = true; }, 170);
        return;
      }
      pop.hidden = true;
      pop.classList?.remove?.('is-open', 'is-closing');
      if (pop.style) pop.style.pointerEvents = '';
    }
    if (chip && typeof chip.setAttribute === 'function') chip.setAttribute('aria-expanded', 'false');
    lastPopupSignature = '';
  }
  function open(opts = null) {
    returnToMobileComposer = Boolean(opts?.returnToMobileComposer);
    const pop = byId('quotaPopover'), chip = byId('quotaChipBtn');
    if (!pop || !chip) return;
    // 手机「+」抽屉触发时配额胶囊可能被收起，允许按最新解析结果打开浮层。
    if (!current) current = resolve();
    if (!current) return;
    pop.hidden = false;
    pop.classList.remove('is-closing');
    pop.classList.add('is-open');
    pop.style.pointerEvents = '';
    chip.setAttribute('aria-expanded', 'true');
    popoverHtml(current);
    if (typeof root.closeMeter === 'function') root.closeMeter();
    const fromMobileComposer = returnToMobileComposer;
    root.CrewDeckOverlayNav?.push?.('quota-popover', () => {
      if (fromMobileComposer) {
        close(true, { fromPop: true });
        root.openMobileComposerSheet?.({ fromPop: true });
      } else {
        close(true, { fromPop: true });
      }
    });
  }
  function toggle() {
    if (byId('quotaPopover')?.hidden) open(); else close();
  }
  async function refresh() {
    if (busy || !current?.visible) return;
    busy = true;
    lastPopupSignature = '';
    if (!byId('quotaPopover')?.hidden) popoverHtml(current);
    try {
      if (current.remote?.provider_id && typeof root.fetch === 'function') {
        const res = await root.fetch('/api/custom-providers/test-remote-quota', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider_id: current.remote.provider_id }),
        });
        const data = await res.json().catch(() => ({}));
        const remote = data?.remote_quota;
        if (res?.ok !== false && usableRemote(remote)) {
          const st = typeof state !== 'undefined' ? state : root.__crewDeckState;
          if (st) {
            st.providerQuotaLive = { ...(st.providerQuotaLive || {}), [current.remote.provider_id]: remote };
            const cached = (st.usageCache?.custom_providers || []).find(row => row && row.id === current.remote.provider_id);
            if (cached) cached.remote_quota = remote;
          }
        }
      } else {
        const opts = { account: current.account || undefined, model: current.model || undefined };
        const fn = current.card
          ? (typeof root.refreshEngineQuotaCard === 'function' ? root.refreshEngineQuotaCard : root.queryEngineQuota)
          : (typeof root.queryEngineQuota === 'function' ? root.queryEngineQuota : root.refreshEngineQuotaCard);
        if (typeof fn === 'function') await fn.call(root, current.engine, opts);
      }
    } catch (_) {
      // 查询接口自身已有错误反馈；胶囊保持最后一次有效快照。
    } finally {
      busy = false;
      current = resolve();
      render();
      if (!byId('quotaPopover')?.hidden) popoverHtml(current);
    }
  }
  async function ensureSummary() {
    const st = typeof state !== 'undefined' ? state : root.__crewDeckState;
    if (!st || (Array.isArray(st.usageCache?.quotas) && st.usageCache.quotas.length)) return;
    try {
      const res = await root.fetch('/api/usage/summary?quotas_only=1', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!res?.ok) return;
      const data = await res.json();
      if (!Array.isArray(data?.quotas)) return;
      // 合并而不是覆盖：保留查询期间刚返回的单引擎新卡片。
      const fresh = new Map(data.quotas.filter(row => row?.engine).map(row => [row.engine, row]));
      const local = st.usageCache?.quotas || [];
      for (const row of local) if (row?.engine && !fresh.has(row.engine)) fresh.set(row.engine, row);
      st.usageCache = { ...(st.usageCache || {}), ...data, quotas: [...fresh.values()] };
      render();
      if (!byId('quotaPopover')?.hidden) popoverHtml(current);
    } catch (_) { /* 首屏静默降级，不弹错误、不阻塞输入。 */ }
  }
  function startTimer() {
    const doc = domDocument();
    if (countdownTimer !== null || !doc || doc.hidden || typeof root.setInterval !== 'function') return;
    countdownTimer = root.setInterval(() => {
      if (domDocument()?.hidden) { stopTimer(); return; }
      render();
      if (!byId('quotaPopover')?.hidden) popoverHtml(current);
    }, 30000);
  }
  function stopTimer() {
    if (countdownTimer !== null && typeof root.clearInterval === 'function') root.clearInterval(countdownTimer);
    countdownTimer = null;
  }
  function onVisibility() {
    const doc = domDocument();
    if (!doc) return;
    if (doc.hidden) stopTimer(); else { render(); startTimer(); }
  }
  function onClick(event) {
    if (event.target.closest('[data-quota-back]')) {
      event.preventDefault();
      root.CrewDeckOverlayNav?.removeTopIf?.('quota-popover');
      close(true, { keepOverlayStack: true });
      root.openMobileComposerSheet?.({ fromBack: true });
      return;
    }
    if (event.target.closest('[data-quota-close]')) {
      event.preventDefault();
      close();
      return;
    }
    if (event.target.closest('[data-quota-refresh]')) { event.preventDefault(); void refresh(); return; }
    if (event.target.closest('[data-quota-open-panel]')) {
      event.preventDefault();
      close(true);
      if (typeof root.openUsageSheet === 'function') root.openUsageSheet(false, 'quotas');
    }
  }
  function onPointer(event) {
    const pop = byId('quotaPopover'), chip = byId('quotaChipBtn');
    if (pop && !pop.hidden && !pop.contains(event.target) && !chip?.contains(event.target)) close();
  }
  function onKey(event) {
    if (event.key === 'Escape' && !byId('quotaPopover')?.hidden) { event.preventDefault(); event.stopPropagation(); close(); byId('quotaChipBtn')?.focus(); }
  }
  // 包装已有 WS 分发函数，原处理逻辑与返回值保持不变；补发本地事件供其它扩展使用。
  function wrapUsageEvents() {
    const handler = root.handleUsageEvent;
    if (typeof handler !== 'function' || wrappedHandler === handler) return;
    wrappedHandler = handler;
    root.handleUsageEvent = function quotaAwareUsageEvent(msg) {
      const result = handler.apply(this, arguments);
      if (msg?.type === 'usage_quota_updated' || msg?.type === 'usage_quotas_refreshed') {
        syncSoon(true);
        const doc = domDocument();
        if (doc && typeof doc.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
          doc.dispatchEvent(new root.CustomEvent('crewdeck:quota-updated', { detail: msg }));
        }
      }
      return result;
    };
    root.handleUsageEvent.__quotaOriginal = handler;
  }
  function mount() {
    const doc = domDocument();
    if (installed || !doc || typeof doc.getElementById !== 'function' || typeof doc.addEventListener !== 'function') return false;
    const chip = byId('quotaChipBtn'), pop = byId('quotaPopover');
    if (!chip || !pop || typeof chip.addEventListener !== 'function' || typeof pop.addEventListener !== 'function') return false;
    installed = true;
    chip.addEventListener('click', toggle);
    pop.addEventListener('click', onClick);
    doc.addEventListener('pointerdown', onPointer, true);
    doc.addEventListener('keydown', onKey, true);
    doc.addEventListener('visibilitychange', onVisibility);
    root.addEventListener?.('resize', position);
    root.addEventListener?.('scroll', position, true);
    wrapUsageEvents();
    lastObserved = '';
    render();
    observe();
    startTimer();
    void ensureSummary();
    return true;
  }
  function unmount() {
    const doc = domDocument();
    installed = false;
    stopTimer();
    if (pendingSync !== null && typeof root.clearTimeout === 'function') root.clearTimeout(pendingSync);
    pendingSync = null;
    observer?.disconnect();
    observer = null;
    byId('quotaChipBtn')?.removeEventListener?.('click', toggle);
    byId('quotaPopover')?.removeEventListener?.('click', onClick);
    doc?.removeEventListener?.('pointerdown', onPointer, true);
    doc?.removeEventListener?.('keydown', onKey, true);
    doc?.removeEventListener?.('visibilitychange', onVisibility);
    root.removeEventListener?.('resize', position);
    root.removeEventListener?.('scroll', position, true);
    if (wrappedHandler && root.handleUsageEvent !== wrappedHandler) {
      // 仅解绑本模块包装；若后续扩展继续包装则保留其包装链。
      let fn = root.handleUsageEvent;
      const chain = [];
      while (typeof fn === 'function' && fn !== wrappedHandler && chain.length < 8) { chain.push(fn); fn = fn.__quotaOriginal; }
      if (fn === wrappedHandler) {
        root.handleUsageEvent = wrappedHandler;
        for (let i = chain.length - 1; i >= 0; i--) { root.handleUsageEvent.__quotaOriginal = root.handleUsageEvent; root.handleUsageEvent = chain[i]; }
      }
    } else if (wrappedHandler) root.handleUsageEvent = wrappedHandler;
    if (typeof root.handleUsageEvent === 'function') root.handleUsageEvent.__quotaOriginal = wrappedHandler;
    wrappedHandler = null;
    close(true);
  }

  const api = {
    ENGINE_NAMES: { ...ENGINE_NAMES },
    resolve: resolve, capabilitiesFor: capabilitiesFor, normalizeWindows: normalizeWindows, remaining: remaining, formatReset: formatReset,
    countdown: countdown, eastEightClock: eastEightClock, chipCopy: chipCopy, chipText: chipText, popoverHtml: popoverHtml,
    cooldownMatchesCurrentModel: cooldownMatchesCurrentModel, cooldownFor: cooldownFor,
    render: render, mount: mount, unmount: unmount, open: open, close: close, refresh: refresh, ensureSummary: ensureSummary,
    startTimer: startTimer, stopTimer: stopTimer, position: position,
    get installed() { return installed; }, get busy() { return busy; }, get current() { return current; },
    get timerRunning() { return countdownTimer !== null; },
  };
  root.CrewDeckComposerQuota = api;
  if (typeof state !== 'undefined') root.__crewDeckState = state;
  const doc = domDocument();
  if (doc?.readyState === 'loading' && typeof doc.addEventListener === 'function') doc.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})(typeof window !== 'undefined' ? window : globalThis);
