// Телефон: мини-плеер (линия трека, плеер на «Моей волне»), плеер на весь экран (подписанные кнопки, режимы,
// путь к альбому и обратно), жесты плеера и связь, пропавшая посреди трека.
import { el } from "./sections.js";             // el(тег, класс, текст) — общий помощник мобильных модулей
import { showToast } from "../app/menu.js";
import { suspectOffline } from "../app/offline.js";
import { offlineFallback, offWaveOn } from "../player/core.js";
import { closeFull, fullPeek, openFull, setFullMode } from "../player/full.js";
const root = document.documentElement;

// ---------- мини-плеер — сам линия трека ----------
// Как мини-вид на компьютере (layout.css, data-ly-ui="super"): заполнение идёт по всей панели. Нажатия по панели
// остаются кнопкам и открытию плеера, а перематывать — тянуть за верхний край (полоса .mgrab над панелью).
function seekBar() {
  const player = document.querySelector(".app > .player"), seek = document.getElementById("seek");
  if (!player || !seek) return;
  const grab = document.createElement("div");
  grab.className = "mgrab";
  const tip = document.createElement("b");
  grab.append(tip);
  player.append(grab);
  const mmss = (s) => { s = Math.max(0, Math.round(s || 0)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
  let on = false;
  const at = (e) => {
    const r = player.getBoundingClientRect();
    const k = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    seek.value = Math.round(+seek.min + k * (seek.max - seek.min));
    seek.style.setProperty("--p", k * 100 + "%");
    tip.textContent = mmss(k * (audio?.duration || 0));
    tip.style.left = k * 100 + "%";
    seek.dispatchEvent(new Event("input", { bubbles: true }));
  };
  grab.addEventListener("pointerdown", (e) => {
    if (seek.disabled || !audio?.duration) return;
    on = true; try { seekDrag = true; } catch {}
    grab.setPointerCapture?.(e.pointerId);
    player.classList.add("m-seeking");
    at(e);
    e.preventDefault();
  });
  grab.addEventListener("pointermove", (e) => { if (on) at(e); });
  const end = () => {
    if (!on) return;
    on = false; try { seekDrag = false; } catch {}
    player.classList.remove("m-seeking");
    seek.dispatchEvent(new Event("change", { bubbles: true }));
  };
  grab.addEventListener("pointerup", end);
  grab.addEventListener("pointercancel", end);
  // свайп по плееру (следующий/предыдущий трек) и открытие плеера на весь экран — не отсюда
  for (const ev of ["touchstart", "touchend", "click"]) grab.addEventListener(ev, (e) => e.stopPropagation(), { passive: ev !== "click" });
}

// ---------- из плеера на весь экран к альбому или автору — и обратно ----------
// Название и исполнитель в плеере на весь экран — ссылки (main.js: закрыть плеер → navigate к альбому/автору).
// «Назад» на открытой так странице возвращает не на прошлую страницу приложения, а в тот же плеер — в том же
// виде (обложка или текст песни). Страницу узнаём по номеру перехода main.js (nav): ушли дальше — уже не она.
function backToFull() {
  const full = document.getElementById("full");
  if (!full) return;
  let from = null;          // { mode, nav } — откуда и на какой странице
  full.addEventListener("click", (e) => {
    if (!e.target.closest("#fTitle, #fArtist .art")) return;
    const mode = full.dataset.mode || "cover";
    from = { mode, nav: -1 };
    setTimeout(() => { try { if (from) from.nav = nav; } catch { from = null; } }, 0);   // navigate() уже прошёл
  }, true);
  document.getElementById("back")?.addEventListener("click", () => {
    let cur = -2;
    try { cur = nav; } catch {}
    if (!from || from.nav !== cur) { from = null; return; }
    const mode = from.mode; from = null;
    setTimeout(() => {
      try { openFull(); if (mode !== (full.dataset.mode || "cover")) setFullMode(mode); } catch {}
    }, 0);
  }, true);                 // до обработчика main.js: он сразу сменит номер перехода
}

// ---------- «Случайный порядок» и «Повтор» в плеере на весь экран ----------
// Это те же кнопки нижней панели (#shuffleBtn, #repeatBtn — в мини-плеере их не видно): копия повторяет их вид
// и состояние (включена, недоступна в волне) и нажимает оригинал. ♡ переезжает к названию — справа от него.
function fullModes() {
  const box = document.querySelector("#full .fbtns"), sh = document.getElementById("shuffleBtn"), rp = document.getElementById("repeatBtn");
  if (!box || !sh || !rp || box.querySelector(".mfmode")) return;
  const mk = (src, id) => {
    const b = el("button", "modebtn mfmode"); b.type = "button"; b.id = id;
    const sync = () => {
      b.innerHTML = src.innerHTML; b.disabled = src.disabled; b.title = src.title;
      b.classList.toggle("on", src.classList.contains("on"));
    };
    sync();
    new MutationObserver(sync).observe(src, { attributes: true, childList: true, subtree: true });
    b.onclick = (e) => { e.stopPropagation(); src.click(); };
    return b;
  };
  box.prepend(mk(sh, "fShuffle"));
  box.append(mk(rp, "fRepeat"));
  const like = document.getElementById("fLike"), titles = document.getElementById("fTitles");
  if (like && titles) titles.append(like);
}

// ---------- связь пропала посреди трека ----------
// Трек из сети (Яндекс, архив) при обрыве не выдаёт ошибку — плеер просто ждёт данных, и волна молча стоит.
// Если позиция не двигается 10 с, а плеер не на паузе, проверяем связь (main.js suspectOffline): её нет —
// переходим на скачанное и кэш (offlineFallback: следующий такой трек в очереди или все скачанные).
function stallGuard() {
  let lastT = -1, since = 0, busy = false;
  setInterval(async () => {
    let a = null, local = false, loading = false;
    try { a = audio; local = curLocal; loading = !!loadAt; } catch { return; }
    if (!a || a.paused || a._native || local || loading || busy) { since = 0; lastT = -1; return; }
    if (a.currentTime !== lastT) { lastT = a.currentTime; since = 0; return; }
    since += 2000;
    // сети уже нет (Android сообщает сразу — MainActivity.watchNetwork) или докачка оборвалась — ждать 10 с незачем
    let gone = !navigator.onLine || !!(a._stream && a._stream.url === a.src && a._stream.failed);
    try { gone ||= !!offline; } catch {}
    if (since < (gone ? 2000 : 10000)) return;
    busy = true; since = 0;
    try {
      const seq = playSeq;
      let asWave = false;
      try { asWave = !!wave?.on; } catch {}
      if (await suspectOffline() && seq === playSeq) await offlineFallback(current, seq, asWave);
    } catch {} finally { busy = false; }
  }, 2000);
}

// ---------- мини-плеер на «Моей волне» ----------
// открыта «Моя волна» и играет она — пуск/пауза уже есть большой кнопкой на экране, в мини-плеере её прячем
// (html.m-wavehere, mobile.css). wave — переменная main.js; #waveBtn меняется при каждой смене состояния
function waveHere() {
  const main = document.querySelector(".app > .main"), wb = document.getElementById("waveBtn");
  if (!main) return;
  const waveOn = () => { try { return (typeof wave === "object" && !!wave?.on) || offWaveOn(); } catch { return false; } };
  // Пуск в мини-плеере: k = 1 — виден, 0 — убран (на «Моей волне», пока играет волна). Место кнопки в разметке
  // остаётся, а двигаются только transform и opacity: кнопка уменьшается и гаснет, «назад» и сердечко съезжают на
  // её место. Ширину не меняем — она пересчитывала бы весь мини-плеер каждый кадр, и анимация шла рывками.
  // При свайпе между разделами k идёт вслед за пальцем (mobile/motion.js → window.mobilePlayK.drag).
  const pb = document.getElementById("play"), pv = document.getElementById("prev"), lk = document.getElementById("likeBtn");
  const still = () => root.dataset.anim === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const kOf = (page) => (page === "wave" && waveOn() ? 0 : 1);
  let k = 1, anims = [];
  const look = (v) => {
    const w = pb?.offsetWidth || 44;
    return [{ scale: String(0.3 + 0.7 * v), opacity: String(v) }, { translate: `${Math.round((1 - v) * w)}px` }];
  };
  const put = (v) => {
    k = v;
    const [a, b] = look(v);
    if (pb) { Object.assign(pb.style, a); pb.style.pointerEvents = v < 0.5 ? "none" : ""; pb.tabIndex = v < 0.5 ? -1 : 0; }
    for (const e of [pv, lk]) if (e) e.style.translate = b.translate;
  };
  const to = (v, animate) => {
    for (const a of anims) a.cancel();
    anims = [];
    if (v === k && !animate) return put(v);
    if (animate && v !== k && !still()) {
      const [a0, b0] = look(k), [a1, b1] = look(v), o = { duration: 300, easing: "cubic-bezier(.3, .9, .3, 1)" };
      if (pb) anims.push(pb.animate([a0, a1], o));
      for (const e of [pv, lk]) if (e) anims.push(e.animate([b0, b1], o));
    }
    put(v);
  };
  const upd = () => {
    const v = kOf(main.dataset.page);
    root.classList.toggle("m-wavehere", v === 0);
    if (v !== k) to(v, true);
  };
  window.mobilePlayK = {
    // свайп от раздела a к b, пройдено p (0…1)
    drag(a, b, p) { for (const x of anims) x.cancel(); anims = []; const ka = kOf(a), kb = kOf(b); if (ka !== kb || k !== ka) put(ka + (kb - ka) * Math.max(0, Math.min(1, p))); },
    sync() { to(kOf(main.dataset.page), true); },      // не дотянули — к виду текущего раздела
    slide(page) { to(kOf(page), true); },              // отпустили на соседнем — к его виду, вместе со страницей
  };
  new MutationObserver(upd).observe(main, { attributes: true, attributeFilter: ["data-page"] });
  if (wb) new MutationObserver(upd).observe(wb, { attributes: true, childList: true });
  upd();
  // невидимые «назад» и «вперёд»: нажатие слева от большой кнопки — предыдущий трек, справа — следующий
  // (те же #prev / #next мини-плеера: нет предыдущего — кнопка выключена, и ничего не происходит)
  const stage = wb?.closest(".stage");
  if (!stage) return;
  stage.addEventListener("click", (e) => {
    if (main.dataset.page !== "wave" || wb.contains(e.target) || e.target.closest("button, a, input, label, .stwrap, .stations")) return;
    const r = wb.getBoundingClientRect(), pad = r.height * 0.6;
    if (e.clientY < r.top - pad || e.clientY > r.bottom + pad) return;     // только на уровне кнопки, не по всему экрану
    const b = document.getElementById(e.clientX < r.left ? "prev" : e.clientX > r.right ? "next" : "");
    if (b && !b.disabled) b.click();
  });
}

// ---------- плеер на весь экран: шапка ----------
// Как на макете: полоска «потяни вниз», слева «свернуть», по центру — откуда играет («Моя волна · Рок», «Играет из
// альбома · …», «Мне нравится»), справа «⋯» — меню трека (то же, что #pMore в мини-плеере). Своя стрелка вместо
// #fClose: тот на компьютере крестик в углу, здесь он спрятан (03-player.css).
function playFrom() {
  let ri = null, offW = false, al = null, ctx = "other", w = null;
  try { ri = window.roomInfo?.(); offW = offWaveOn(); al = playAlbum; ctx = playCtx; w = wave; } catch {}
  if (ri) return ["Слушать вместе", ri.code ? `Комната ${ri.code}` : ""];
  if (offW) return ["Моя волна", "По скачанным"];
  if (w?.on) return ["Моя волна", w.album?.title ? `по «${w.album.title}»` : w.name || ""];
  if (al?.track) return ["Из поиска", ""];
  if (al) return ["Играет из альбома", al.title || ""];
  if (ctx === "likes") return ["Играет из", "Мне нравится"];
  if (ctx === "playlist") return ["Играет из плейлиста", ""];
  if (ctx === "search") return ["Из поиска", ""];
  return ["Сейчас играет", ""];
}
function fullTop() {
  const wrap = document.querySelector("#full .fwrap"), full = document.getElementById("full");
  if (!wrap || wrap.querySelector(".mftop")) return;
  const top = el("div", "mftop");
  const grab = el("i", "mfgrab"); grab.setAttribute("aria-hidden", "true");
  const down = el("button", "mftbtn mfdown"); down.type = "button"; down.title = "Свернуть"; down.setAttribute("aria-label", "Свернуть");
  down.append(el("span", "mpico i-down"));
  down.onclick = (e) => { e.stopPropagation(); closeFullSafe(); };
  const mid = el("div", "mffrom"), k = el("span", "mfkick"), t = el("b", "mfsrc");
  t.setAttribute("data-noi18n", "");            // название альбома или жанра — как есть
  mid.append(k, t);
  const more = el("button", "mftbtn mfmore"); more.type = "button"; more.title = "Ещё"; more.setAttribute("aria-label", "Ещё");
  more.append(el("span", "mpico i-more"));
  more.onclick = (e) => {
    e.stopPropagation();
    const m = document.getElementById("pMore");
    if (!m || m.disabled) return;
    closeFullSafe(); m.click();
  };
  top.append(grab, down, mid, more);
  wrap.prepend(top);
  const paint = () => {
    if (full.hidden) return;
    const [a, b] = playFrom();
    k.textContent = a; t.textContent = b; t.hidden = !b;
  };
  new MutationObserver(paint).observe(full, { attributes: true, attributeFilter: ["hidden"] });
  try { window.Whisper?.on?.("track", paint); } catch {}
  paint();
}

// ---------- плеер на весь экран: подписанные кнопки внизу ----------
// Очередь, Текст (песни), Слушать вместе, Сон — те же кнопки приложения, только крупно и с подписью; «Ещё» — в шапке
// справа (fullTop). В мини-плеере их нет (там — лайк, пуск и следующий)
function fullActions() {
  const wrap = document.querySelector("#full .fwrap");
  if (!wrap || wrap.querySelector(".mfacts")) return;
  const box = el("div", "mfacts");
  const act = (icon, title, fn) => {
    const b = el("button", "mfact"); b.type = "button";
    b.append(el("span", "mpico " + icon), el("span", "", title));
    b.onclick = (e) => { e.stopPropagation(); fn(b); };
    box.append(b);
    return b;
  };
  act("i-queue", "Очередь", () => { closeFullSafe(); window.qToggle?.(); });
  const kar = act("i-lyrics", "Текст", lyricsToggle);
  // текст на экране — кнопка подсвечена (режим меняют и сама кнопка, и щелчок по обложке, и main.js при смене трека)
  const full = document.getElementById("full");
  const mark = () => { const on = full?.dataset.mode === "lyrics"; kar.classList.toggle("on", on); kar.setAttribute("aria-pressed", on ? "true" : "false"); };
  if (full) { mark(); new MutationObserver(mark).observe(full, { attributes: true, attributeFilter: ["data-mode"] }); }
  act("i-together", "Вместе", () => { closeFullSafe(); document.getElementById("togetherBtn")?.click(); });
  act("i-sleep", "Сон", () => { closeFullSafe(); document.getElementById("sleepBtn")?.click(); });
  wrap.append(box);
}
const closeFullSafe = () => { try { if (typeof closeFull === "function") closeFull(); } catch {} };
// текст песни ⇄ обложка. Текста нет — так и говорим (щелчок по обложке тогда открыл бы картинку на весь экран)
function lyricsToggle() {
  const f = document.getElementById("full"), box = document.getElementById("fLyrics");
  if (!f) return;
  try {
    if (f.dataset.mode === "lyrics") { fullPeek(true); return; }
    if (box && box.childElementCount) { fullPeek(false); return; }
  } catch {}
  try { showToast("У этой песни нет текста", 2500); } catch {}
}

// ---------- жесты плеера ----------
// мини-плеер: влево — следующий, вправо — предыдущий; плеер на весь экран: вниз — свернуть. Кнопки остаются.
function playerSwipes() {
  const swipe = (node, fn) => {
    if (!node) return;
    let s = null;
    node.addEventListener("touchstart", (e) => {
      const t = e.touches[0];
      s = e.touches.length === 1 && !e.target.closest("input, button, .flyrics.synced, .flyrics.plain") ? { x: t.clientX, y: t.clientY, at: Date.now() } : null;
    }, { passive: true });
    node.addEventListener("touchend", (e) => {
      if (!s) return;
      const t = e.changedTouches[0], dx = t.clientX - s.x, dy = t.clientY - s.y, dt = Date.now() - s.at;
      s = null;
      if (dt < 700) fn(dx, dy);
    }, { passive: true });
  };
  swipe(document.querySelector(".app > .player"), (dx, dy) => {
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 2) return;
    document.getElementById(dx < 0 ? "next" : "prev")?.click();
  });
  swipe(document.getElementById("full"), (dx, dy) => {
    if (dy > 90 && dy > Math.abs(dx) * 2) closeFullSafe();
  });
}

export { seekBar, backToFull, fullModes, stallGuard, waveHere, fullTop, fullActions, playerSwipes };
