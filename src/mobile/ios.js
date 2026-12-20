// iPhone: то, чего у Android нет или что там делает система.
//  * «Назад» — свайп от левого края (на Android — системный жест / кнопка → MainActivity → whisperBack).
//    Работает там, где есть куда вернуться: страница внутри раздела, открытое окно, настройки из профиля.
//    Между разделами (Волна, Коллекция…) по-прежнему листает motion.js — там этот жест не мешает.
//  * лёгкая вибрация (Taptic Engine) на лайк и переключение раздела — WhisperIOS.haptic (Swift-плагин).
// Звук, экран блокировки и наушники — в Swift (src-tauri/plugins/whisper-ios), отступы под чёлку — 08-ios.css.
import { el } from "./sections.js";

const EDGE = 24, GO = 72;

function edgeBack() {
  const main = document.querySelector(".app > .main");
  const TABS = ["wave", "likes", "radarBtn", "mprofile"];
  // есть ли куда возвращаться: иначе свайп от края отдаём листанию разделов (motion.js)
  const canBack = () => {
    if (window.mobileOpened?.()) return true;
    const back = document.getElementById("back");
    if (back && !back.hidden) return true;
    return !TABS.includes(main?.dataset.page || "");
  };
  const arrow = el("div", "ios-back", "‹");
  document.body.append(arrow);
  let s = null;
  const P = { passive: true };
  addEventListener("touchstart", (e) => {
    s = null;
    const t = e.touches[0];
    if (e.touches.length !== 1 || t.clientX > EDGE || !canBack()) return;
    s = { x: t.clientX, y: t.clientY, dx: 0, on: false };
  }, { passive: true, capture: true });
  addEventListener("touchmove", (e) => {
    if (!s) return;
    const t = e.touches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (!s.on) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) { s = null; return; }   // это прокрутка
      if (dx < 10) return;
      s.on = true;
    }
    s.dx = dx;
    const k = Math.min(1, dx / GO);
    arrow.style.setProperty("--k", k.toFixed(3));
    arrow.style.top = t.clientY + "px";
    arrow.classList.add("on");
    arrow.classList.toggle("go", k >= 1);
  }, P);
  const end = () => {
    if (!s) return;
    const go = s.on && s.dx >= GO;
    s = null;
    arrow.classList.remove("on", "go");
    arrow.style.setProperty("--k", "0");
    if (go) { window.WhisperIOS?.haptic("light"); window.whisperBack?.(); }
  };
  addEventListener("touchend", end, P);
  addEventListener("touchcancel", end, P);
}

function haptics() {
  const H = window.WhisperIOS?.haptic;
  if (!H) return;
  document.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    if (t.closest(".likebtn, #likeBtn, #disBtn")) H("light");
    else if (t.closest(".m-nav button, .side .nav")) H("select");
  }, true);
}

function iosStart() {
  edgeBack();
  haptics();
}

export { iosStart };
