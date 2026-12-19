const SHELL = 'tailai-shell-9b0783279f';
const STATIC = 'tailai-static-9b0783279f';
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
    if (typeof registration?.showNotification === 'function') {
      await registration.showNotification(payload.title || 'CrewDeck 提醒', {
        body: payload.body || '',
        icon: payload.icon || '/static/apple-touch-icon.png',
        badge: '/static/apple-touch-icon.png',
        tag: payload.tag || 'tailai-push',
        data: payload.data || {}
      });
      // 系统通知成功后向同源窗口回传，供页面抑制右上角重复卡片；失败静默不影响角标。
      const noticeScope = payload.data?.scope, noticeId = payload.data?.id;
      if (['cloud', 'pc'].includes(noticeScope) && typeof noticeId === 'string' && noticeId
          && typeof self.clients?.matchAll === 'function') {
        try {
          const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          for (const client of windows) {
            try {
              // 仅向同源窗口广播互斥消息，与 notificationclick 的同源校验保持一致。
              if (new URL(client.url).origin === self.location?.origin && typeof client.postMessage === 'function') client.postMessage({ type: 'tailai_system_notified', scope: noticeScope, id: noticeId, tag: payload.tag || 'tailai-push' });
            } catch (_) {}
          }
        } catch (_) {}
      }
    }
    // 角标更新失败不影响通知展示，未提供角标时保持原值。
    const count = payload.badge == null || payload.badge === '' ? NaN : Number(payload.badge);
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
