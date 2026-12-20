// Окно виджета плагина (plugwin.rs). Своего API у окна нет: что показать, говорит Rust (plugw_hello — по метке окна),
// сообщения плагина уходят главному окну (plugw_up), ответы и события приходят обратно (событие plugw-down).
// Плагин живёт в той же песочнице, что и в главном окне: iframe sandbox="allow-scripts", протокол wplug со своей CSP.
// Перетаскивает окно и убирает его только человек — полоской сверху, она вне страницы плагина.
(() => {
  const T = window.__TAURI__;
  const inv = (cmd, args) => T.core.invoke(cmd, args);
  const frame = document.getElementById("pw");
  const base = (() => { try { return T.core.convertFileSrc("", "wplug").replace(/\/?$/, "/"); } catch { return "wplug://localhost/"; } })();
  const close = () => inv("plugw_close").catch(() => {});
  inv("plugw_hello").then((h) => {
    document.title = h.name;
    frame.title = h.name;
    document.getElementById("name").textContent = h.name;
    frame.src = base + h.path;
  }, close);
  document.getElementById("close").onclick = close;
  // только простые данные (окно — через JSON): что не переводится в JSON, не уходит
  addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow || !e.data || typeof e.data !== "object" || typeof e.data.height === "number") return;
    let m;
    try { m = JSON.parse(JSON.stringify(e.data)); } catch { return; }
    inv("plugw_up", { m }).catch(() => {});
  });
  T.event.listen("plugw-down", (e) => { try { frame.contentWindow?.postMessage(e.payload, "*"); } catch {} });
})();
