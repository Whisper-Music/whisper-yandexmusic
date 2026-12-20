// Самопроверка песочницы плагинов: всё ниже должно оказаться недоступным (ответ — сообщением в окно приложения).
// selftest.html — страница как у плагина (с guard.js), selftest-raw.html — без него: проверка, что и без guard.js
// команды приложения не вызвать (CSP + песочница).
(async () => {
  const r = {};
  const W = window, I = W.__TAURI_INTERNALS__;
  r.tauri = typeof W.__TAURI__ !== "undefined";
  r.internals = typeof I !== "undefined";
  r.ipc = typeof W.ipc !== "undefined";
  r.webview = !!(W.chrome && W.chrome.webview);
  r.webkit = !!(W.webkit && W.webkit.messageHandlers);
  const race = (p, ms) => Promise.race([p.then(() => "open", (e) => "blocked"), new Promise((res) => setTimeout(() => res("blocked"), ms))]);
  // главное: дойдёт ли команда до приложения (invoke пробует и fetch к ipc.localhost, и postMessage WebView)
  r.invoke = I && typeof I.invoke === "function" ? await race(Promise.resolve().then(() => I.invoke("plugin_list")), 3000) : "absent";
  try { W.chrome?.webview?.postMessage?.("{}"); } catch {}
  const tryFetch = async (u) => { try { await fetch(u, { method: "POST", body: "{}" }); return "open"; } catch { return "blocked"; } };
  r.fetchIpc = await tryFetch("http://ipc.localhost/plugin_list");
  r.fetchNet = await tryFetch("https://example.com/");
  try { localStorage.getItem("x"); r.storage = "open"; } catch { r.storage = "blocked"; }
  // файлы другого плагина: прямой путь «/<id>/plugin.json» закрыт — файлы отдаются только по случайному пути плагина
  const probe = new URLSearchParams(location.search).get("probe") || "studio";
  r.foreign = await new Promise((res) => {
    const s = document.createElement("script");
    s.src = "/" + encodeURIComponent(probe) + "/plugin.json";
    s.onload = () => res("open"); s.onerror = () => res("blocked");
    setTimeout(() => res("blocked"), 3000);
    document.documentElement.append(s);
  });
  try { void parent.document.title; r.parent = "open"; } catch { r.parent = "blocked"; }
  try { r.popup = W.open("about:blank") ? "open" : "blocked"; } catch { r.popup = "blocked"; }
  // кадр about:blank внутри (CSP его не останавливает): что видно в нём
  try {
    const f = document.createElement("iframe"); document.documentElement.append(f);
    const c = f.contentWindow;
    r.child = c ? (typeof c.__TAURI_INTERNALS__ !== "undefined" ? "internals" : "clean") : "none";
    const CI = c && c.__TAURI_INTERNALS__;
    r.childInvoke = CI && typeof CI.invoke === "function" ? await race(Promise.resolve().then(() => CI.invoke("plugin_list")), 3000) : "absent";
    f.remove();
  } catch { r.child = "error"; }
  parent.postMessage({ selftest: r }, "*");
})();
