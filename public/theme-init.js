/* 首屏同步恢复深浅主题，避免 stylesheet 加载后先闪黑/闪白再跳变。CSP 允许同源 classic 脚本。 */
(function () {
  var THEME_KEY = 'jot-theme-v3';
  var THEME_COLORS = { dark: '#181715', light: '#f6f6f3' };
  function applyTheme(v) {
    var mode = v === 'light' ? 'light' : 'dark';
    var root = document.documentElement;
    if (root.dataset.theme !== mode) root.dataset.theme = mode;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_COLORS[mode]);
    return mode;
  }
  function readSavedTheme() {
    try {
      return localStorage.getItem(THEME_KEY);
    } catch (_) {
      return 'dark';
    }
  }
  function saveTheme(v) {
    var mode = applyTheme(v);
    try {
      localStorage.setItem(THEME_KEY, mode);
    } catch (_) {}
    return mode;
  }
  window.__infThemeKey = THEME_KEY;
  window.__infApplyTheme = applyTheme;
  window.__infSaveTheme = saveTheme;
  applyTheme(readSavedTheme());
  window.addEventListener('storage', function (ev) {
    if (!ev || ev.key === null || ev.key === THEME_KEY) applyTheme(ev ? ev.newValue : readSavedTheme());
  });
})();
