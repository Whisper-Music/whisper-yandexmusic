// Первый скрипт любой страницы плагина (протокол wplug вставляет его сам, до всего остального): убирает из окна
// плагина то, что WebView подкладывает во все кадры, — мост Tauri (__TAURI__, __TAURI_INTERNALS__, ipc) и каналы
// сообщений WebView2 / WebKit. Это вторая стена: первая — CSP (connect-src 'none') и песочница iframe, которые не дают
// достучаться до команд приложения и без этого. Часть свойств (__TAURI_INTERNALS__, ipc) неудаляемая — от них
// остаются пустые замороженные объекты. Проверка обеих стен — /_sdk/selftest.html и selftest-raw.html (smoke
// «плагины: песочница»: команда не доходит ни с guard.js, ни без него).
(() => {
  "use strict";
  const kill = (o, k) => {
    try { delete o[k]; } catch {}
    try { if (k in o) Object.defineProperty(o, k, { value: undefined, writable: false, configurable: false }); } catch {}
    try { if (o[k] && typeof o[k] === "object") { for (const p of Object.keys(o[k])) { try { delete o[k][p]; } catch {} } Object.freeze(o[k]); } } catch {}
  };
  for (const k of Object.getOwnPropertyNames(window)) if (/^__TAURI/.test(k)) kill(window, k);
  for (const k of ["ipc", "__TAURI__", "__TAURI_INTERNALS__", "__TAURI_IPC__", "__TAURI_INVOKE_KEY__", "__TAURI_METADATA__"]) kill(window, k);
  try { if (window.chrome) kill(window.chrome, "webview"); } catch {}
  try { if (window.webkit) kill(window.webkit, "messageHandlers"); kill(window, "webkit"); } catch {}
})();
