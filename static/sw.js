const SHELL = 'tailai-shell-03ba74e67a';
const STATIC = 'tailai-static-03ba74e67a';
// 查询服务端是否仍应展示通知：1500ms 超时，失败按未决处理不影响主流程。
async function fetchShouldDisplay(tag, noticeId, noticeMid) {
  if (typeof fetch !== 'function') return null;
  let timer = null;
  let controller = null;
  if (typeof AbortController === 'function' && typeof setTimeout === 'function') {
    controller = new AbortController();
    timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, 1500);
  }
  try {
    const url = '/api/push/should-display?scope=cloud&id=' + encodeURIComponent(noticeId)
      + '&tag=' + encodeURIComponent(tag) + '&mid=' + encodeURIComponent(String(noticeMid));
    const options = { credentials: 'same-origin', cache: 'no-store' };
    if (controller) options.signal = controller.signal;
    const response = await fetch(url, options);
    if (!response || response.ok === false) return null;
    const data = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
    return data && typeof data === 'object' ? data : null;
  } catch (_) {
    return null;
  } finally {
    if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
  }
}
// 向同源窗口实时询问用户是否正聚焦查看目标会话：150ms 超时或异常一律按未查看处理。
async function queryClientViewing(client, scope, id) {
  if (typeof MessageChannel !== 'function' || typeof client?.postMessage !== 'function') return false;
  return await new Promise(resolve => {
    let settled = false;
    let timer = null;
    const channel = new MessageChannel();
    const finish = value => {
      if (settled) return;
      settled = true;
      if (timer !== null && typeof clearTimeout === 'function') {
        try { clearTimeout(timer); } catch (_) {}
      }
      try { channel.port1.onmessage = null; } catch (_) {}
      try { channel.port1.close?.(); } catch (_) {}
      try { channel.port2.close?.(); } catch (_) {}
      resolve(value === true);
    };
    channel.port1.onmessage = ev => finish(ev?.data?.viewing === true);
    if (typeof setTimeout === 'function') {
      timer = setTimeout(() => finish(false), 150);
    }
    try {
      // 携带 port2 让页面通过 MessagePort 定向回复，避免影响其他窗口。
      client.postMessage({ type: 'TAILAI_QUERY_VIEWING', scope, id }, [channel.port2]);
    } catch (_) {
      finish(false);
    }
  });
}
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let payload = {};
    // 推送载荷优先按 JSON 解析，兼容只提供文本的推送服务。
    try {
      if (typeof event.data?.json === 'function') payload = await event.data.json();
      else if (typeof event.data?.text === 'function') payload = JSON.parse(await event.data.text());
    } catch (_) {
      try {
        if (typeof event.data?.text === 'function') payload = JSON.parse(await event.data.text());
      } catch (_) {}
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
    const registration = self.registration;
    const noticeData = payload.data && typeof payload.data === 'object' ? payload.data : {};
    const noticeScope = noticeData.scope, noticeId = noticeData.id;
    const noticeTag = payload.tag || 'tailai-push';
    // 消息编号优先取载荷显式字段，否则从 tailai:<scope>:<id>:msg:<mid>:<status> 标签中解析。
    const noticeMid = payload.mid ?? noticeData.mid ?? noticeData.last_msg_id ?? noticeData.message_id ?? (() => {
      const matched = /(?:^|:)msg:([^:]+):/.exec(String(noticeTag));
      return matched ? matched[1] : '';
    })();
    // 同源窗口正聚焦可见且停留在当前会话时免弹系统通知。
    if ((noticeScope === 'cloud' || noticeScope === 'pc') && typeof noticeId === 'string' && noticeId
        && typeof self.clients?.matchAll === 'function') {
      try {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of windows || []) {
          try {
            const clientUrl = new URL(client.url);
            if (clientUrl.origin !== self.location?.origin) continue;
            // 隐藏窗口不可能正在查看会话，直接跳过。
            if (client.visibilityState === 'hidden') continue;
            const focused = client.focused === true || (client.focused === undefined && client.visibilityState === 'visible');
            const hashMatch = /^#thread=([^&]+)/.exec(clientUrl.hash || '');
            // 地址栏带 #thread=<id> 且窗口聚焦时直接认定正在查看；无 hash 时询问页面实时状态。
            const hashViewing = Boolean(noticeScope === 'cloud' && focused && hashMatch && decodeURIComponent(hashMatch[1]) === String(noticeId));
            if (hashViewing || await queryClientViewing(client, noticeScope, noticeId)) return;
          } catch (_) {}
        }
      } catch (_) {}
    }
    // 读取服务端发送时间，区分新鲜实时推送与离线积压的陈旧推送。
    const sentAt = Number(payload.sent_at ?? noticeData.sent_at);
    const isFreshRealtimePush = Number.isFinite(sentAt) && sentAt > 0 && Math.abs(Date.now() - sentAt * 1000) < 15000;
    let decisionBadge = null;
    let skipShowNotification = false;
    // 离线积压旧推送在展示前先向服务端复核：若已读则清理旧通知并静默退出，避免先弹出再缩回的闪烁。
    if (noticeScope === 'cloud' && typeof noticeId === 'string' && noticeId && !isFreshRealtimePush) {
      const decision = await fetchShouldDisplay(noticeTag, noticeId, noticeMid);
      if (decision && decision.display === false) {
        try {
          if (typeof registration?.getNotifications === 'function') {
            const notes = await registration.getNotifications();
            const prefix = 'tailai:cloud:' + noticeId + ':';
            for (const note of notes || []) {
              const data = note?.data || {};
              const sameTarget = data.scope === 'cloud' && String(data.id || '') === String(noticeId);
              const noteTag = String(note?.tag || '');
              const sameTag = noteTag === String(noticeTag) || noteTag.startsWith(prefix);
              if (sameTarget || sameTag) {
                try { note?.close?.(); } catch (_) {}
              }
            }
          }
        } catch (_) {}
        skipShowNotification = true;
      }
      if (decision && decision.badge !== undefined && decision.badge !== null) decisionBadge = decision.badge;
    }
    if (!skipShowNotification && typeof registration?.showNotification === 'function') {
      // 写入 shownAt 供页面清理系统通知时识别刚弹出的横幅并启用保护期。
      const shownAt = Date.now();
      await registration.showNotification(payload.title || 'CrewDeck 提醒', {
        body: payload.body || '',
        icon: payload.icon || '/static/apple-touch-icon.png',
        badge: '/static/apple-touch-icon.png',
        tag: noticeTag,
        data: { ...noticeData, shownAt }
      });
      // 系统通知成功后向同源窗口回传，供页面抑制右上角重复卡片；失败静默不影响角标。
      if (['cloud', 'pc'].includes(noticeScope) && typeof noticeId === 'string' && noticeId
          && typeof self.clients?.matchAll === 'function') {
        try {
          const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          for (const client of windows) {
            try {
              // 仅向同源窗口广播互斥消息，与 notificationclick 的同源校验保持一致。
              if (new URL(client.url).origin === self.location?.origin && typeof client.postMessage === 'function') client.postMessage({ type: 'tailai_system_notified', scope: noticeScope, id: noticeId, tag: noticeTag });
            } catch (_) {}
          }
        } catch (_) {}
      }
    }
    // 角标更新失败不影响通知展示，未提供角标时保持原值。
    const badgeSource = decisionBadge !== null ? decisionBadge : payload.badge;
    const count = badgeSource == null || badgeSource === '' ? NaN : Number(badgeSource);
    const nav = self.navigator;
    if (Number.isInteger(count) && count > 0 && typeof nav?.setAppBadge === 'function') {
      try { await nav.setAppBadge(count); } catch (_) {}
    } else if (count === 0) {
      try {
        if (typeof nav?.clearAppBadge === 'function') await nav.clearAppBadge();
        else if (typeof nav?.setAppBadge === 'function') await nav.setAppBadge(0);
      } catch (_) {}
    }
  })().catch(() => {}));
});
self.addEventListener('notificationclick', event => {
  event.notification?.close?.();
  const {scope, id, url} = event.notification?.data || {};
  event.waitUntil((async () => {
    const registration = self.registration;
    // 点击时关闭同一 scope + id 的积压通知，避免旧通知继续停留。
    try {
      if (typeof registration?.getNotifications === 'function') {
        const notes = await registration.getNotifications();
        const prefix = scope && id ? 'tailai:' + scope + ':' + id + ':' : '';
        for (const note of notes || []) {
          if (note === event.notification) continue;
          const data = note?.data || {};
          const sameTarget = data.scope === scope && String(data.id || '') === String(id);
          const sameTag = Boolean(prefix) && String(note?.tag || '').startsWith(prefix);
          if (sameTarget || sameTag) {
            try { note?.close?.(); } catch (_) {}
          }
        }
      }
    } catch (_) {}
    // 云端通知点击后立即上报全局已读，其他设备同步撤回同会话提醒。
    if (scope === 'cloud' && id && typeof fetch === 'function') {
      try {
        const pending = fetch('/api/threads/' + encodeURIComponent(id) + '/read', { method: 'POST', credentials: 'same-origin' });
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch (_) {}
    }
    const windows = typeof self.clients?.matchAll === 'function'
      ? await self.clients.matchAll({type: 'window', includeUncontrolled: true}) : [];
    const client = windows.find(item => {
      try { return new URL(item.url).origin === self.location?.origin; } catch (_) { return false; }
    });
    // 已有同源窗口直接唤醒并通知页面；冷启动则打开指定会话深链。
    const target = url || (scope === 'cloud' && id ? '/#thread=' + encodeURIComponent(id) : '/');
    if (!client) {
      if (typeof self.clients?.openWindow === 'function') await self.clients.openWindow(target);
      return;
    }
    if (typeof client.focus === 'function') await client.focus();
    if (typeof client.postMessage === 'function') client.postMessage({type: 'tailai_open_task', scope, id});
  })().catch(() => {}));
});
self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
  // 回传当前 SW 壳与静态缓存标识，供前端识别页面已加载资源是否已追平 waiting 版本。
  else if (event.data?.type === 'GET_SW_META') event.ports?.[0]?.postMessage?.({shell: SHELL, static: STATIC});
});
self.addEventListener('install', event => {
  // 预缓存成功后立即结束 install，进入可供前端监听的 waiting；失败则保留旧壳。
  const shellUrl = new URL('/', self.location.origin).href;
  event.waitUntil((async () => {
    const response = await fetch(shellUrl, {cache: 'no-cache'});
    if (!response.ok) throw new Error('shell precache HTTP ' + response.status);
    const cache = await caches.open(SHELL);
    await cache.put(shellUrl, response.clone());
    // 不调用 skipWaiting：由安全协调器在用户确认后发送 SKIP_WAITING。
  })());
});
self.addEventListener('activate', event => event.waitUntil((async () => {
  // 只删除带明确版本号的旧壳/静态缓存，未知第三方缓存不动。
  const old = (await caches.keys()).filter(key => /^tailai-(shell|static)-[0-9a-f]{8,}$/.test(key) && ![SHELL, STATIC].includes(key));
  await Promise.all(old.map(key => caches.delete(key)));
  await self.clients.claim();
})()));

async function fetchAndStore(bucket, request, options) {
  const response = await fetch(request, options);
  // 服务端瞬断返回的错误页不能覆盖可用外壳。
  if (response.status >= 500) throw new Error('origin HTTP ' + response.status);
  if (response.ok) await caches.open(bucket).then(cache => cache.put(request, response.clone())).catch(() => {});
  return response;
}
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url), path = url.pathname;
  if (request.method !== 'GET' || url.origin !== self.location.origin || /^\/(api|ws)(\/|$)/.test(path)) return;
  if (request.mode === 'navigate' || ['/', '/index.html'].includes(path) || request.headers.get('accept')?.includes('text/html')) {
    event.respondWith(fetchAndStore(SHELL, request, {cache:'no-cache'}).catch(async error => {
      // 导航离线时优先命中原请求，未命中再回退到当前版本首页外壳。
      const shell = await caches.open(SHELL);
      const cached = await shell.match(request) || await shell.match(new URL('/', self.location.origin).href);
      if (cached) return cached;
      throw error;
    }));
  } else if (/^\/static\/(fonts\/|icon\.svg$|icon-192\.png$|icon-512\.png$|apple-touch-icon\.png$)/.test(path) || /\.woff2?$/.test(path) || path === '/manifest.webmanifest' || (path.startsWith('/static/') && url.searchParams.has('v'))) {
    event.respondWith(caches.open(STATIC).then(cache => cache.match(request)).then(hit => hit || fetchAndStore(STATIC, request)));
  }
});
