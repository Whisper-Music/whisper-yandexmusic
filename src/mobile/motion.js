// Движение, как в мобильных приложениях. Страницы — одно полотно: новая въезжает сбоку и сдвигает прежнюю (вглубь —
// справа, назад — слева, разделы нижней панели — со стороны своей кнопки), а разделы можно листать пальцем: обе
// страницы едут за ним, на полпути видны половины обеих. Обложку в плеере на весь экран листают так же — треки.
// Анимации выключены (data-anim="off") или система просит меньше движения — всё работает без них.
import { hasPrev, prevTrack } from "../player/core.js";

const root = document.documentElement;
const still = () => root.dataset.anim === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches;
const EASE = "cubic-bezier(.2, .8, .2, 1)";

// ---------- страницы ----------
// Разделы нижней панели слева направо: data-page у .main и их кнопки. Страницы профиля (статистика, настройки,
// студия, пульт, друзья) стоят «за» профилем: туда — справа, обратно в профиль — слева.
const TABS = ["wave", "likes", "radarBtn", "mprofile"];
const BTNS = ["wave", "likes", "radarBtn", "profile"];
const SUB = ["statsBtn", "settingsBtn", "studioBtn", "remoteBtn", "friendsBtn"];
const GAP = 16;                                       // просвет между страницами, пока едут обе

// Снимок страницы — неподвижная копия .main (те же классы — те же стили). Без скрытых частей; у длинных списков —
// только строки, что на экране (сверху отступ на высоту пропущенных): копия всех «Лайков» заняла бы заметное время.
// top — какой страница будет, если открыть её заново (раздел открывается прокрученным в начало).
function build(main, top = false) {
  const r = main.getBoundingClientRect(), off = top ? main.scrollTop : 0;
  const vTop = r.top - off, vBot = r.bottom - off;
  const lite = (n) => {
    if (n.matches(".list") && n.childElementCount > 40) {
      const c = n.cloneNode(false), nr = n.getBoundingClientRect();
      let first = null;
      for (const li of n.children) {
        const lr = li.getBoundingClientRect();
        if (lr.bottom < vTop || !lr.height) continue;
        if (lr.top > vBot) break;
        first ||= lr;
        c.append(li.cloneNode(true));
      }
      if (first) c.style.paddingTop = `${first.top - nr.top - (parseFloat(getComputedStyle(n).borderTopWidth) || 0)}px`;
      return c;
    }
    if (!n.querySelector(".list")) return n.cloneNode(true);
    const c = n.cloneNode(false);
    for (const k of n.children) if (!k.hidden) c.append(lite(k));
    return c;
  };
  const g = main.cloneNode(false);
  for (const k of main.children) if (!k.hidden) g.append(lite(k));
  g.classList.add("mghost"); g.removeAttribute("id"); g.inert = true;
  g.setAttribute("aria-hidden", "true"); g.setAttribute("data-noi18n", "");
  g.dataset.sc = String(top ? 0 : main.scrollTop);
  Object.assign(g.style, { position: "fixed", margin: "0", overflow: "hidden", pointerEvents: "none", zIndex: "3", willChange: "translate" });
  return g;
}
// поставить снимок на место .main (рядом с ней в разметке)
function place(main, g) {
  const r = main.getBoundingClientRect();
  g.style.translate = "";
  Object.assign(g.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  main.after(g);
  // fixed считается от предка с transform / backdrop-filter, если такой есть, — подвигаем на разницу
  const gr = g.getBoundingClientRect();
  if (Math.abs(gr.left - r.left) > 0.5 || Math.abs(gr.top - r.top) > 0.5) {
    g.style.left = `${2 * r.left - gr.left}px`; g.style.top = `${2 * r.top - gr.top}px`;
  }
  g.scrollTop = +g.dataset.sc || 0;
  return g;
}
const snapshot = (main) => place(main, build(main));

// то, что листается вбок само (ленты вкладок, ползунки, поля ввода), свайпом между разделами не считается
function sideways(el, main) {
  for (let n = el; n && n !== main; n = n.parentElement) {
    if (n.matches?.("input, textarea, select, [contenteditable], .chips, .lyseg, .plbar, .settabs, .eqpresets, .stations, input[type=range]")) return true;
    if (n.scrollWidth > n.clientWidth + 4 && /auto|scroll/.test(getComputedStyle(n).overflowX)) return true;
  }
  return false;
}

function pageMotion() {
  const main = document.querySelector(".app > .main");
  if (!main) return;
  const width = () => main.getBoundingClientRect().width + GAP;
  const where = (p = main.dataset.page || "") => {
    const sub = SUB.includes(p);
    return { p, sub, tab: sub ? TABS.length - 1 : TABS.indexOf(p) };
  };
  // направление: 1 — новая справа, -1 — слева, 0 — смена на месте (откуда пришли, неясно), null — без движения
  const between = (a, b) => {
    if (a.p === b.p) return null;                                  // тот же раздел (обновили)
    if (b.sub && a.p === "mprofile") return 1;
    if (a.sub && b.p === "mprofile") return -1;
    if (a.tab >= 0 && b.tab >= 0 && a.tab !== b.tab) return b.tab > a.tab ? 1 : -1;
    if (a.tab < 0 && b.tab >= 0) return 0;                         // со страницы альбома или артиста — в раздел
    return 1;
  };
  // Раздел открыли свайпом, а его уже было видно (снимок или он сам ехал за пальцем) — своя анимация появления
  // страницы у темы («Мел» рисует страницу заново) доигрывается сразу, иначе страница перерисуется на глазах.
  // Бесконечные анимации (вращение, мерцание) не трогаем.
  const settleAnims = () => {
    try {
      for (const a of main.getAnimations({ subtree: true })) {
        if (typeof CSSAnimation !== "undefined" && !(a instanceof CSSAnimation)) continue;
        const t = a.effect?.getComputedTiming?.();
        if (t && isFinite(t.endTime) && (a.currentTime ?? 0) < 250) a.finish();
      }
    } catch {}
  };

  // Снимки разделов «как при открытии»: делаются, когда с раздела уходят, и показывают соседний раздел сразу,
  // как только палец пошёл вбок, — без отрисовки настоящего (он рисуется, только если на нём и отпустили).
  const shots = new Map();
  const remember = () => {
    const p = main.dataset.page || "";
    if (!TABS.includes(p) || still()) return;
    shots.get(p)?.remove();
    shots.set(p, build(main, true));
  };

  let run = null, drag = false, doneAt = 0, lastP = main.dataset.page || "";
  // идущий переход доводим сразу — следующий начинается с чистого места
  const finish = () => {
    if (!run) return;
    for (const a of run.anims) a.cancel();
    run.g?.remove(); main.style.translate = ""; main.style.willChange = "";
    run = null;
  };
  const push = (g, dir) => {
    const W = width(), o = { duration: 280, easing: EASE };
    const anims = dir
      ? [main.animate([{ translate: `${dir * W}px 0` }, { translate: "0 0" }], o),
         g.animate([{ translate: "0 0" }, { translate: `${-dir * W}px 0` }], { ...o, fill: "forwards" })]
      : [main.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" }),
         g.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, easing: "ease-out", fill: "forwards" })];
    const me = run = { g, anims };
    anims[1].onfinish = () => { if (run === me) finish(); };
  };

  // navigate / goTop / «Назад» (app/nav.js): снимок прежней страницы — до показа новой, движение — сразу после
  window.navMove = (kind) => {
    if (drag) return null;                                         // раздел открыл свайп — он и ведёт движение
    finish();
    const a = where(lastP);
    const g = still() ? null : snapshot(main);
    remember();
    return () => {
      doneAt = performance.now(); lastP = main.dataset.page || "";
      const d = kind === "fwd" ? 1 : kind === "back" ? -1 : between(a, where());
      if (d == null || !g) { g?.remove(); return; }
      push(g, d);
    };
  };
  // страницы, которые модули ядра открывают сами, мимо navigate (пульт, друзья): прежней уже не видно —
  // новая просто въезжает
  new MutationObserver(() => {
    const p = main.dataset.page || "";
    if (p === lastP) return;
    const a = where(lastP); lastP = p;
    if (drag || performance.now() - doneAt < 80 || still()) return;   // этот переход уже показали
    const d = between(a, where(p));
    if (!d) return;
    finish();
    const me = run = { anims: [main.animate([{ translate: `${d * width()}px 0` }, { translate: "0 0" }], { duration: 280, easing: EASE })] };
    me.anims[0].onfinish = () => { if (run === me) run = null; };
  }).observe(main, { attributes: true, attributeFilter: ["data-page"] });

  // открыть раздел свайпом: navMove молчит (движение ведёт жест), анимация появления у темы — сразу доиграна
  const openTab = (i) => {
    drag = true;
    document.getElementById(BTNS[i])?.click();
    settleAnims();
    lastP = main.dataset.page || ""; doneAt = performance.now();
    drag = false;
  };

  // ---------- листать разделы пальцем ----------
  // Палец пошёл вбок — текущая страница сразу едет за ним, соседний раздел рядом. Есть снимок соседа — показываем
  // его, настоящий рисуем, только если отпустили за серединой (или смахнули быстро); не дотянули — текущая просто
  // возвращается, её никто не перерисовывает. Снимка нет (раздел ещё не открывали) — сосед рисуется по-настоящему
  // кадром позже, а при возврате текущая открывается заново под своим снимком.
  // Движение и отпускание слушаем на самом элементе под пальцем, а не на .main: раздел, открываясь, может убрать его
  // из документа (радар перерисовывает список) — тогда до .main события уже не доходят, а ему — да.
  let s = null, tgt = null;
  const P = { passive: true };
  const unhook = () => {
    if (!tgt) return;
    tgt.removeEventListener("touchmove", move, P); tgt.removeEventListener("touchend", end, P); tgt.removeEventListener("touchcancel", end, P);
    tgt = null;
  };
  main.addEventListener("touchstart", (e) => {
    s = null; unhook();
    if (run && drag) return;                                         // ещё доезжает прошлый свайп
    if (e.touches.length !== 1 || sideways(e.target, main) || window.mobileOpened?.()) return;
    const i = TABS.indexOf(main.dataset.page || "");
    if (i < 0) return;                       // открыт не раздел, а страница внутри (альбом, настройки) — свайпом не уходим
    const t = e.touches[0];
    s = { x: t.clientX, y: t.clientY, i, on: false, dx: 0, pts: [] };
    tgt = e.target;
    tgt.addEventListener("touchmove", move, P); tgt.addEventListener("touchend", end, P); tgt.addEventListener("touchcancel", end, P);
  }, P);
  // кто где стоит: своя страница — под пальцем, сосед — на ширину страницы в сторону
  const apply = (st) => {
    const x = st.dx;
    if (st.peer) { main.style.translate = `${x}px 0`; st.peer.style.translate = `${x + st.side * st.W}px 0`; }
    else if (st.g) { st.g.style.translate = `${x}px 0`; main.style.translate = `${x + st.side * st.W}px 0`; }
    else main.style.translate = `${x}px 0`;
    // капля нижней панели и пуск мини-плеера — за пальцем, на ту же долю пути
    const p = -st.side * x / st.W;
    window.mobileNavPill?.drag(st.i, st.i + st.side, p);
    window.mobilePlayK?.drag(TABS[st.i], TABS[st.i + st.side], p);
  };
  const begin = (st, side) => {
    finish();
    st.on = true; st.side = side; st.W = width();
    const j = st.i + side;
    if (!BTNS[j]) { st.edge = true; return; }                       // дальше разделов нет — страница пружинит
    if (still()) { st.plain = true; return; }
    main.style.willChange = "translate";
    const shot = shots.get(TABS[j]);
    if (shot) { st.peer = place(main, shot); return; }
    st.wait = true;
    requestAnimationFrame(() => {
      if (st.done || !st.wait) return;
      st.wait = false;
      main.style.translate = "";
      st.scroll = main.scrollTop;
      st.g = snapshot(main);                                         // своя — снимком, сосед рисуется в .main
      remember();
      openTab(j);
      apply(st);
    });
  };
  function move(e) {
    if (!s) return;
    const t = e.touches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (!s.on) {
      const ax = Math.abs(dx), ay = Math.abs(dy);
      if (ay >= 8 && ay > ax) { s = null; return; }                 // листают вверх-вниз
      if (ax < 6 || ax <= ay) return;
      begin(s, dx < 0 ? 1 : -1);
    }
    s.pts.push([e.timeStamp || performance.now(), dx]); if (s.pts.length > 5) s.pts.shift();
    if (s.plain) { s.dx = dx; return; }
    if (s.edge) { s.dx = dx / 4; main.style.translate = `${s.dx}px 0`; return; }
    s.dx = s.side > 0 ? Math.min(0, dx) : Math.max(0, dx);           // за исходное место не тянется
    apply(s);
  }
  function end() {
    unhook();
    if (!s?.on) { s = null; return; }
    const st = s; s = null; st.done = true;
    const j = st.i + st.side;
    if (st.plain) { if (Math.abs(st.dx) > 70) document.getElementById(BTNS[j])?.click(); return; }
    const back = () => {
      window.mobileNavPill?.sync(); window.mobilePlayK?.sync();
      main.style.translate = ""; main.style.willChange = "";
      if (st.dx) main.animate([{ translate: `${st.dx}px 0` }, { translate: "0 0" }], { duration: 220, easing: EASE });
    };
    if (st.edge) return back();
    const p = st.pts, v = p.length > 1 ? (p[p.length - 1][1] - p[0][1]) / Math.max(1, p[p.length - 1][0] - p[0][0]) : 0;
    const prog = -st.side * st.dx / st.W, fling = -st.side * v;      // px/мс в сторону новой страницы
    const commit = prog > 0.5 || (prog > 0.03 && fling > 0.25);
    if (st.wait) {                                                   // сосед не успел появиться — обычный переход
      st.wait = false; back();
      if (commit) document.getElementById(BTNS[j])?.click();
      return;
    }
    const mine = st.peer ? main : st.g, other = st.peer || main;
    const from = st.dx, to = commit ? -st.side * st.W : 0;
    const dur = Math.max(120, Math.min(280, Math.abs(to - from) / Math.max(Math.abs(v), 1.4)));
    const o = { duration: dur, easing: "cubic-bezier(.25, .8, .3, 1)", fill: "forwards" };
    const anims = [
      mine.animate([{ translate: `${from}px 0` }, { translate: `${to}px 0` }], o),
      other.animate([{ translate: `${from + st.side * st.W}px 0` }, { translate: `${to + st.side * st.W}px 0` }], o),
    ];
    mine.style.translate = ""; other.style.translate = "";
    // капля доезжает вместе со страницами: к новому разделу или обратно
    if (commit) { window.mobileNavPill?.slide(j); window.mobilePlayK?.slide(TABS[j]); }
    else { window.mobileNavPill?.sync(); window.mobilePlayK?.sync(); }
    const g = st.peer || st.g;
    const me = run = { g, anims };
    drag = true;
    anims[0].onfinish = () => {
      if (run !== me) return;
      run = null; drag = false;
      if (st.peer) {
        if (commit) { remember(); openTab(j); }                    // снимок соседа прикрывает, пока раздел рисуется
        for (const a of anims) a.cancel();
        main.style.willChange = "";
        if (commit) requestAnimationFrame(() => requestAnimationFrame(() => g.remove())); else g.remove();
        return;
      }
      if (commit) { for (const a of anims) a.cancel(); g.remove(); main.style.willChange = ""; return; }
      // не дотянули, а сосед уже нарисован в .main: открываем свой раздел заново под его снимком
      for (const a of anims) a.cancel();
      openTab(st.i);
      main.style.willChange = "";
      main.scrollTop = st.scroll;
      requestAnimationFrame(() => { main.scrollTop = st.scroll; requestAnimationFrame(() => g.remove()); });
    };
  }
}

// ---------- обложка в плеере на весь экран: листать треки ----------
// Обложка идёт за пальцем; отпустили дальше четверти ширины (или смахнули быстро) — она улетает, включается
// соседний трек, его обложка въезжает с другой стороны. Прошлого трека нет — обложка пружинит и возвращается.
function coverSwipe() {
  const full = document.getElementById("full"), cv = document.getElementById("fCover");
  if (!full || !cv) return;
  let s = null, dragged = 0, anim = null;
  const clear = () => { cv.style.translate = ""; cv.style.opacity = ""; };
  const settle = (x) => {
    clear();
    if (!x || still()) return;
    anim = cv.animate([{ translate: `${x}px 0` }, { translate: "0 0" }], { duration: 260, easing: EASE });
  };
  cv.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    s = e.touches.length === 1 && full.dataset.mode !== "lyrics" ? { x: t.clientX, y: t.clientY, at: Date.now(), on: false, dx: 0 } : null;
  }, { passive: true });
  cv.addEventListener("touchmove", (e) => {
    if (!s) return;
    const t = e.touches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (!s.on) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.5) { s = null; return; }   // это жест вниз (свернуть плеер)
      s.on = true; anim?.cancel();
    }
    s.dx = dx > 0 && !hasPrev() ? dx / 3 : dx;                       // прошлого нет — тянется туго
    const w = cv.offsetWidth || 300;
    cv.style.translate = `${s.dx}px 0`;
    cv.style.opacity = String(1 - Math.min(0.6, Math.abs(s.dx) / w * 0.6));
  }, { passive: true });
  const end = () => {
    if (!s?.on) { s = null; return; }
    const { dx, at } = s; s = null; dragged = Date.now();
    const w = cv.offsetWidth || 300, fast = Math.abs(dx) > 40 && Date.now() - at < 250;
    if (!((Math.abs(dx) > w * 0.25 || fast) && (dx < 0 || hasPrev()))) return settle(dx);
    const dir = dx < 0 ? 1 : -1;                                     // 1 — следующий
    const go = () => { if (dir > 0) document.getElementById("next")?.click(); else prevTrack(true); };
    if (still()) { clear(); go(); return; }
    const out = cv.animate([{ translate: `${dx}px 0`, opacity: cv.style.opacity || 1 }, { translate: `${-dir * w * 1.1}px 0`, opacity: 0 }],
      { duration: 170, easing: "ease-in", fill: "forwards" });
    anim = out;
    out.onfinish = () => {
      go(); clear(); out.cancel();
      anim = cv.animate([{ translate: `${dir * w * 0.5}px 0`, opacity: 0 }, { translate: "0 0", opacity: 1 }], { duration: 280, easing: EASE });
    };
  };
  cv.addEventListener("touchend", end, { passive: true });
  cv.addEventListener("touchcancel", () => { if (s?.on) settle(s.dx); s = null; }, { passive: true });
  // после перетаскивания браузер шлёт «щелчок» — он открыл бы обложку на весь экран
  cv.addEventListener("click", (e) => { if (Date.now() - dragged < 400) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
}

export { pageMotion, coverSwipe };
