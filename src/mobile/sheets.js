// Телефон: всё, что открывается поверх экрана, — лист снизу, как «Настроить волну»: выезжает снизу, его можно
// потянуть пальцем вниз — уезжает и закрывается (не дотянул — возвращается). Окна делают свои модули (details.js,
// welcome.js, core/queue.js, pages/wave.js, меню трека) — здесь их только замечаем по разметке и закрываем
// их же кнопкой или функцией, поэтому всё, что окно делает при закрытии (вернуть перенесённые блоки и т. п.), остаётся.
// Вид листа — mobile/styles/07-sheets.css.
const root = document.documentElement;
const still = () => root.dataset.anim === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches;
const esc = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
const EASE = "cubic-bezier(.2, .8, .2, 1)";

// лист · обёртка с затемнением (если есть) · как закрыть
const KINDS = [
  { sel: ".dtwrap:not(.hidden) > .modalbox", wrap: true, close: (s) => s.querySelector(".dtx")?.click() || esc() },
  { sel: ".modal:not(#login):not(.dtwrap):not(.hidden) > .modalbox", wrap: true, close: () => esc() },
  { sel: ".wncard", close: (s) => s.querySelector(".wnx")?.click() },
  { sel: "#qPanel:not([hidden])", close: () => window.qToggle?.() },
  { sel: "#stations:not([hidden])", close: () => esc() },
  { sel: ".tmenu:not([hidden])", close: () => window.closeTrackMenu?.() },
];
const visible = (el) => el.isConnected && el.getClientRects().length > 0;

function sheets() {
  const shown = new Set(), hooked = new WeakSet();
  const scan = () => {
    const now = new Set();
    for (const k of KINDS) for (const s of document.querySelectorAll(k.sel)) {
      if (!visible(s)) continue;
      now.add(s);
      if (!shown.has(s)) { s._sheet = k; hook(s); enter(s, k); }
    }
    shown.clear(); for (const s of now) shown.add(s);
  };
  let q = 0;
  new MutationObserver(() => { if (!q) q = requestAnimationFrame(() => { q = 0; scan(); }); })
    .observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "class"] });

  // появление: лист едет снизу, затемнение проявляется
  function enter(s, k) {
    if (!s.querySelector(":scope > .msgrab")) { const g = document.createElement("i"); g.className = "msgrab"; g.setAttribute("aria-hidden", "true"); s.prepend(g); }
    if (still()) return;
    s.animate([{ translate: "0 100%" }, { translate: "0 0" }], { duration: 320, easing: EASE });
    if (k.wrap) s.parentElement?.animate([{ backgroundColor: "rgba(0,0,0,0)" }, {}], { duration: 260, easing: "ease-out" });
  }

  // потянуть вниз: только когда содержимое под пальцем прокручено к началу, иначе это прокрутка списка
  function hook(s) {
    if (hooked.has(s)) return;
    hooked.add(s);
    let st = null;
    const scrolled = (t) => { for (let n = t; n && n !== s.parentElement; n = n.parentElement) if (n.scrollTop > 0) return true; return false; };
    s.addEventListener("touchstart", (e) => {
      const t = e.touches[0];
      st = e.touches.length === 1 && !e.target.closest("input[type=range], textarea, .lyseg, .chips") && !scrolled(e.target)
        ? { y: t.clientY, x: t.clientX, on: false, dy: 0, pts: [] } : null;
    }, { passive: true });
    s.addEventListener("touchmove", (e) => {
      if (!st) return;
      const t = e.touches[0], dy = t.clientY - st.y, dx = t.clientX - st.x;
      if (!st.on) {
        if (dy < -6 || Math.abs(dx) > Math.abs(dy) + 4) { st = null; return; }   // вверх или вбок — не наше
        if (dy < 8) return;
        st.on = true; st.h = s.getBoundingClientRect().height;
      }
      st.dy = Math.max(0, dy);
      st.pts.push([e.timeStamp, st.dy]); if (st.pts.length > 5) st.pts.shift();
      s.style.translate = `0 ${st.dy}px`;
    }, { passive: true });
    const end = () => {
      const x = st; st = null;
      if (!x?.on) return;
      const p = x.pts, v = p.length > 1 ? (p[p.length - 1][1] - p[0][1]) / Math.max(1, p[p.length - 1][0] - p[0][0]) : 0;
      s.style.translate = "";
      if (x.dy > x.h * 0.25 || (x.dy > 30 && v > 0.5)) {
        const a = s.animate([{ translate: `0 ${x.dy}px` }, { translate: "0 105%" }], { duration: 200, easing: "ease-in", fill: "forwards" });
        a.onfinish = () => { (s._sheet || {}).close?.(s); requestAnimationFrame(() => a.cancel()); };
      } else s.animate([{ translate: `0 ${x.dy}px` }, { translate: "0 0" }], { duration: 220, easing: EASE });
    };
    s.addEventListener("touchend", end, { passive: true });
    s.addEventListener("touchcancel", end, { passive: true });
  }
  scan();
}

export { sheets };
