/* CrewDeck 布局跳动现场诊断（96_jump_probe）
 * 仅在 URL 带 ?jumpdebug=1 或 sessionStorage.tailaiJumpDebug=1 时启用；
 * 对普通用户零开销（模块直接返回）。采集滚动容器、末张卡片与输入框骨架的逐帧几何，
 * 以及触摸/滚动/视口/内容尺寸事件，用于定位 iPad Safari 流式期间整卡上下跳动。
 * 数据仅保存在本机内存，点击角标后由用户手动复制，不外发。 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  let on = false;
  try {
    if (/[?&]jumpdebug=1/.test(location.search)) {
      on = true;
      sessionStorage.setItem('tailaiJumpDebug', '1');
    } else if (sessionStorage.getItem('tailaiJumpDebug') === '1') on = true;
  } catch (_) { /* sessionStorage 不可用时仅认 URL 参数 */ }
  if (!on) return;

  const now = () => Math.round(performance.now());
  const samples = [];   // 逐帧几何，仅记录变化
  const events = [];    // 离散事件（滚动/触摸/视口/突变/RO）
  let frames = 0, last = null, stopped = false;

  const pushEvt = (kind, detail) => {
    if (events.length < 3000) events.push(Object.assign({ t: now(), k: kind }, detail));
  };

  const lastCard = () => {
    const list = document.querySelectorAll('#chatStream article[data-msg-id], #chatStream div.turn-user[data-msg-id]');
    return list.length ? list[list.length - 1] : null;
  };

  const sample = () => {
    if (stopped) return;
    frames++;
    const sc = document.getElementById('chatScroll');
    const card = lastCard();
    const stage = document.querySelector('.composer-stage');
    const r = card && card.getBoundingClientRect ? card.getBoundingClientRect() : null;
    const sg = stage && stage.getBoundingClientRect ? stage.getBoundingClientRect() : null;
    const vv = window.visualViewport;
    const cur = {
      t: now(),
      msg: card ? String(card.dataset.msgId || '') : '',
      top: sc ? Math.round(sc.scrollTop * 10) / 10 : 0,
      sh: sc ? sc.scrollHeight : 0,
      ch: sc ? sc.clientHeight : 0,
      absT: r ? Math.round(r.top * 10) / 10 : null,
      absB: r ? Math.round(r.bottom * 10) / 10 : null,
      cardH: r ? Math.round(r.height) : null,
      stageTop: sg ? Math.round(sg.top * 10) / 10 : null,
      ih: window.innerHeight,
      vvh: vv ? Math.round(vv.height * 10) / 10 : 0,
      vvt: vv ? Math.round(vv.offsetTop * 10) / 10 : 0,
      wy: Math.round((window.scrollY || 0) * 10) / 10,
    };
    if (last && samples.length < 12000) {
      const diff = { t: cur.t };
      let changed = false;
      for (const k of Object.keys(cur)) {
        if (k === 't') continue;
        if (cur[k] !== last[k]) { diff[k] = cur[k]; changed = true; }
      }
      if (changed) samples.push(diff);
    } else if (!last) samples.push(Object.assign({}, cur));
    last = cur;
    requestAnimationFrame(sample);
  };

  const bind = () => {
    const sc = document.getElementById('chatScroll');
    if (!sc) { setTimeout(bind, 500); return; }
    sc.addEventListener('scroll', () => pushEvt('scroll', { top: Math.round(sc.scrollTop * 10) / 10 }), { passive: true });
    sc.addEventListener('wheel', () => pushEvt('wheel'), { passive: true });
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
      sc.addEventListener(type, ev => pushEvt(type, { n: ev.touches ? ev.touches.length : 0 }), { passive: true });
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => pushEvt('vv-resize', { h: Math.round(window.visualViewport.height * 10) / 10, ot: Math.round(window.visualViewport.offsetTop * 10) / 10 }));
      window.visualViewport.addEventListener('scroll', () => pushEvt('vv-scroll', { ot: Math.round(window.visualViewport.offsetTop * 10) / 10, pt: Math.round(window.visualViewport.pageTop * 10) / 10 }));
    }
    // 记录消息流子节点增删与属性翻转（折叠 open 切换等）
    const stream = document.getElementById('chatStream');
    if (stream && typeof MutationObserver === 'function') {
      let mutCount = 0, mutLast = 0;
      new MutationObserver(records => {
        mutCount += records.length;
        const t = now();
        if (t - mutLast >= 120) { pushEvt('mut', { n: mutCount }); mutCount = 0; mutLast = t; }
      }).observe(stream, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'class', 'style', 'hidden'] });
    }
    // 消息流直接子节点与输入框骨架的高度变化
    if (typeof ResizeObserver === 'function') {
      const seen = new WeakMap();
      const ro = new ResizeObserver(entries => {
        for (const e of entries) {
          const h = Math.round((e.borderBoxSize && e.borderBoxSize[0] ? e.borderBoxSize[0].blockSize : e.contentRect.height) * 10) / 10;
          const prev = seen.get(e.target); seen.set(e.target, h);
          if (prev != null && prev !== h) {
            const el = e.target;
            pushEvt('ro', {
              from: prev, to: h,
              sel: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList && el.classList.length ? '.' + [...el.classList].slice(0, 2).join('.') : ''),
              txt: String(el.textContent || '').trim().slice(0, 40),
            });
          }
        }
      });
      const observeKids = () => {
        for (const el of stream.children) ro.observe(el);
        const stage = document.querySelector('.composer-stage');
        if (stage) ro.observe(stage);
        ro.observe(sc);
      };
      observeKids();
      new MutationObserver(observeKids).observe(stream, { childList: true });
    }
    requestAnimationFrame(sample);
  };

  // 角标：显示采样与事件量，点击复制完整报告
  const badge = document.createElement('button');
  badge.type = 'button';
  badge.textContent = '跳诊v2…';
  badge.style.cssText = 'position:fixed;left:10px;bottom:10px;z-index:99999;padding:6px 10px;border-radius:8px;border:1px solid #8884;background:#222d;color:#fff;font:12px/1.4 monospace;opacity:.85';
  const appVer = () => {
    const s = document.querySelector('script[src*="/static/app.js"]');
    const c = document.querySelector('link[href*="/static/app.css"]');
    return {
      js: (s && (s.getAttribute('src') || '').split('v=')[1]) || '',
      css: (c && (c.getAttribute('href') || '').split('v=')[1]) || '',
    };
  };
  badge.addEventListener('click', () => {
    const report = {
      probeVer: 2,
      build: appVer(),
      ua: navigator.userAgent,
      dpr: window.devicePixelRatio,
      standalone: (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true,
      capturedAt: new Date().toISOString(),
      perfNow: now(),
      frames,
      samples,
      events,
    };
    const text = JSON.stringify(report);
    const done = ok => { badge.textContent = ok ? '已复制 ' + Math.round(text.length / 1024) + 'KB' : '复制失败'; };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
    } else {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.cssText = 'position:fixed;left:0;top:0;opacity:0';
      document.body.appendChild(ta); ta.select();
      try { done(document.execCommand('copy')); } catch (_) { done(false); }
      ta.remove();
    }
  });
  const mount = () => { document.body.appendChild(badge); };
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount, { once: true });
  setInterval(() => { if (!/复制|失败/.test(badge.textContent)) badge.textContent = '跳诊v2 f' + frames + ' s' + samples.length + ' e' + events.length; }, 2000);
  window.__jumpProbeStop = () => { stopped = true; };
  bind();
})();
