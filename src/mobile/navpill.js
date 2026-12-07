// Нижняя панель: «капля» под значком выбранного раздела переезжает к новому, слегка вытягиваясь по пути, — видно,
// откуда и куда перешли. При свайпе между разделами едет вслед за пальцем (mobile/motion.js → window.mobileNavPill).
// Видна во встроенных стилях (01-layout.css); у тем выбранный раздел выделяет сама тема.
const BTNS = ["wave", "likes", "radarBtn", "profile"];
const TABS = ["wave", "likes", "radarBtn", "mprofile"];
const SUB = ["statsBtn", "settingsBtn", "studioBtn", "remoteBtn", "friendsBtn"];   // страницы профиля — подсвечен «Профиль»
const root = document.documentElement;
const still = () => root.dataset.anim === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches;

function navPill() {
  const main = document.querySelector(".app > .main"), app = document.querySelector("body > .app");
  if (!main || !app) return;
  const pill = document.createElement("i");
  pill.className = "mnavpill"; pill.setAttribute("aria-hidden", "true");
  app.append(pill);
  const idx = () => { const p = main.dataset.page || ""; return SUB.includes(p) ? 3 : TABS.indexOf(p); };
  const rect = (i) => { const r = document.getElementById(BTNS[i])?.getBoundingClientRect(); return r?.width ? r : null; };
  // место капли для «дробного» раздела: 1.5 — ровно между вторым и третьим
  const pos = (f) => {
    const a = Math.floor(f), b = Math.ceil(f), ra = rect(a), rb = rect(b);
    if (!ra || !rb) return null;
    const ca = ra.left + ra.width / 2, cb = rb.left + rb.width / 2;
    // translate одним числом (только по X) — так строка читается обратно такой же и её можно сравнивать
    return { t: `${Math.round(ca + (cb - ca) * (f - a) - pill.offsetWidth / 2)}px`, top: `${Math.round(ra.top)}px` };
  };
  let anim = null;
  const go = (i, animate) => {
    const to = i < 0 ? null : pos(i);
    if (to && animate && anim?.playState === "running" && pill.style.translate === to.t) return;   // уже едет туда
    anim?.cancel(); anim = null;
    pill.style.scale = "";
    if (i < 0) { pill.classList.remove("on"); return; }          // альбом, артист — ни один раздел не выбран
    if (!to) return;
    const from = pill.style.translate, was = pill.classList.contains("on");
    pill.style.top = to.top; pill.style.translate = to.t;
    pill.classList.add("on");
    if (animate && was && from && from !== to.t && !still()) {
      anim = pill.animate([
        { translate: from, scale: "1 1" },
        { scale: "1.45 .86", offset: 0.45 },
        { translate: to.t, scale: "1 1" },
      ], { duration: 380, easing: "cubic-bezier(.3, .9, .3, 1)" });
    }
  };
  new MutationObserver(() => go(idx(), true)).observe(main, { attributes: true, attributeFilter: ["data-page"] });
  addEventListener("resize", () => go(idx(), false));
  requestAnimationFrame(() => go(idx(), false));
  window.mobileNavPill = {
    // свайп: p — сколько пройдено от раздела i к j (0…1); по пути капля вытягивается
    drag(i, j, p) {
      anim?.cancel(); anim = null;
      p = Math.max(0, Math.min(1, p));
      const g = pos(i + (j - i) * p);
      if (!g) return;
      pill.style.translate = g.t;
      pill.style.scale = `${1 + 0.4 * Math.sin(Math.PI * p)} 1`;
    },
    sync() { go(idx(), true); },          // отпустили, не дотянув, — обратно к выбранному
    slide(i) { go(i, true); },            // отпустили на соседнем — доезжает к нему вместе со страницей
  };
}

export { navPill };
