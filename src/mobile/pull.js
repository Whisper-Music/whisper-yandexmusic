// Телефон: потянуть страницу вниз (когда она прокручена к самому верху) — обновить её.
// Страница рисуется заново тем же, чем открылась (view из app/nav.js), а данные — заново из сети: лайки, плейлисты
// и автор забываются из памяти (likes.done, PL, artistCache — переменные main.js). Профиль — ник и аватар из архива,
// у страниц ядра (друзья, пульт, профиль архива) — их собственное открытие.
// Тянуть можно только вертикально и только с верха страницы; не там, где листается своё (поля, ленты, текст песни),
// и не поверх окон и плеера на весь экран.
const root = document.documentElement;

function pullRefresh() {
  const main = document.querySelector(".app > .main");
  if (!main || main.querySelector(".mpull")) return;
  const ind = document.createElement("div");
  ind.className = "mpull"; ind.setAttribute("aria-hidden", "true");
  ind.append(document.createElement("i"));
  document.body.append(ind);
  const LIMIT = 72;           // столько пикселей (после «тугой» пружины) — уже обновить
  let s = null, pull = 0, busy = false;
  const inner = (el) => {
    for (let n = el; n && n !== main; n = n.parentElement) {
      if (n.matches?.("input, textarea, select, [contenteditable], .stations, .flyrics, .tmenu, .modal")) return true;
      if (n.scrollHeight > n.clientHeight + 4 && n.scrollTop > 0 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return true;
    }
    return false;
  };
  const show = (px) => {
    const k = Math.min(1, px / LIMIT);
    ind.style.setProperty("--pull", `${Math.round(px)}px`);
    ind.style.setProperty("--k", k.toFixed(3));
    ind.classList.toggle("ready", k >= 1);
    ind.classList.toggle("on", px > 4);
  };
  main.addEventListener("touchstart", (e) => {
    if (busy || e.touches.length !== 1 || main.scrollTop > 0 || window.mobileOpened?.() || inner(e.target)) { s = null; return; }
    const t = e.touches[0];
    s = { x: t.clientX, y: t.clientY, dir: 0 };
    pull = 0;
  }, { passive: true });
  main.addEventListener("touchmove", (e) => {
    if (!s) return;
    const t = e.touches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    // направление решается по первым 10 px: вбок — это свайп между разделами, а не обновление
    if (!s.dir && Math.hypot(dx, dy) > 10) s.dir = Math.abs(dy) > Math.abs(dx) * 1.3 && dy > 0 ? 1 : -1;
    if (s.dir !== 1 || main.scrollTop > 0) { if (pull) { pull = 0; show(0); } return; }
    pull = Math.min(LIMIT * 1.4, dy * 0.5);     // тянется туже пальца — как в системных списках
    show(pull);
  }, { passive: true });
  const end = () => {
    if (!s) return;
    const go = s.dir === 1 && pull >= LIMIT;
    s = null; pull = 0;
    if (!go) { show(0); return; }
    refresh();
  };
  main.addEventListener("touchend", end, { passive: true });
  main.addEventListener("touchcancel", () => { s = null; pull = 0; show(0); }, { passive: true });

  async function refresh() {
    busy = true;
    ind.classList.add("busy");
    show(LIMIT);
    const pg = main.dataset.page || "";
    try {
      // забыть то, что страница взяла бы из памяти
      try { if (pg === "likes" && likes) likes.done = false; } catch {}
      try { if (["likes", "playlist"].includes(pg) || /playlist/i.test(pg)) { PL.list = null; PL.full.clear(); } } catch {}
      try { if (pg === "artist") artistCache.clear(); } catch {}
      if (pg === "mprofile") await window.mobileProfileRefresh?.();
      else if (typeof view === "function") await view();
    } catch (e) { console.warn("обновление страницы:", e); }
    // дать странице дорисоваться: индикатор уходит, когда новый список уже на экране
    await new Promise((r) => setTimeout(r, 450));
    ind.classList.remove("busy");
    show(0);
    busy = false;
  }
  // сразу после «Назад» или смены раздела индикатор не должен висеть
  new MutationObserver(() => { if (!busy) show(0); }).observe(main, { attributes: true, attributeFilter: ["data-page"] });
  root.classList.add("m-pull");
}

export { pullRefresh };
