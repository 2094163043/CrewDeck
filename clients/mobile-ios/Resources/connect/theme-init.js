/* 在首次绘制前恢复主题；文档根节点尚未就绪时直接跳过，避免阻断页面加载。 */
(function () {
  'use strict';
  var root = typeof document !== 'undefined' ? document.documentElement : null;
  if (!root) return;
  try {
    var saved = localStorage.getItem('tailai_theme') || window.__TAILAI_INITIAL_THEME || 'system';
    var dark = saved === 'dark' || (saved === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    root.dataset.theme = dark ? 'dark' : 'light';
    var themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.setAttribute('content', dark ? '#0b0e14' : '#f7f5f0');
  } catch (_) {
    root.dataset.theme = 'light';
  }
})();
