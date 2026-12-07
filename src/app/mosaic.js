// Мозаика — другой вид результатов поиска и «Радара новинок»: плитки из обложек разного размера. Порядок — как в
// списке: слева направо и сверху вниз (CSS grid, grid-auto-flow: row dense — мелкие плитки досыпаются в дыры, но по
// порядку), лучшее совпадение — всегда большая плитка в левом верхнем углу. При наведении — название, автор и «играть».
// Настройка — Интерфейс → Расположение: «Поиск и новинки» (Список / Мозаика) и «Узор мозаики» (Акцент / Крупно /
// Ровно / Случайно — случайный узор новый при каждой отрисовке). localStorage ym_mosaic { view, shape };
// смена — событие whisper:mosaic (поиск и радар перерисовываются сами).
// ES-модуль: его импортируют pages/search.js и pages/radar.js.
import { ICON, mkImg } from "./base.js";

const KEY = "ym_mosaic";
const VIEWS = ["list", "mosaic"], SHAPES = ["accent", "big", "even", "random"];
const CELL = 112, GAP = 10;                       // ширина клетки, от неё — сколько столбцов помещается
// узоры: [ширина, высота] в клетках; первая плитка — своя (крупная), дальше узор повторяется по кругу
const SHAPE = {
  accent: { first: [3, 3], cycle: [[1, 1], [1, 1], [2, 2], [1, 1], [1, 2], [2, 1], [1, 1], [1, 1], [2, 2], [1, 1], [2, 1], [1, 1], [1, 2]] },
  big: { first: [3, 3], cycle: [[2, 2], [2, 2], [1, 1], [1, 1], [2, 2], [1, 2], [2, 1], [1, 1], [2, 2], [1, 1]] },
  even: { first: [2, 2], cycle: [[1, 1]] },
};
// случайный узор: чаще мелкие плитки, иногда крупные и вытянутые
const RAND = [[[1, 1], 34], [[2, 2], 20], [[2, 1], 14], [[1, 2], 14], [[3, 2], 6], [[2, 3], 6], [[3, 3], 3], [[1, 1], 3]];

function load() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "{}") || {};
    return { view: VIEWS.includes(v.view) ? v.view : "list", shape: SHAPES.includes(v.shape) ? v.shape : "accent" };
  } catch { return { view: "list", shape: "accent" }; }
}
let st = load();
const mosaicOn = () => st.view === "mosaic";

function pickRand() {
  let r = Math.random() * 100;
  for (const [s, w] of RAND) { if ((r -= w) <= 0) return s; }
  return [1, 1];
}
// размер плитки по её номеру (у «Случайно» — заново при каждом показе)
function spanAt(i) {
  if (st.shape === "random") return i === 0 ? [3, 3] : pickRand();
  const s = SHAPE[st.shape] || SHAPE.accent;
  return i === 0 ? s.first : s.cycle[(i - 1) % s.cycle.length];
}
const TAIL = 4;           // последние плитки — по одной клетке: досыпаются в дыры, край полотна ровнее

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

function makeTile(it, i) {
  const [w, h] = spanAt(i);
  const t = el("div", "mtile" + (i === 0 ? " first" : "") + (it.wave ? " mwave" : ""));
  t.tabIndex = 0; t.setAttribute("role", "button");
  t.setAttribute("aria-label", [it.title, it.sub].filter(Boolean).join(" — "));
  t._w = w; t._h = h;
  if (it.id != null) t.dataset.id = it.id;
  if (it.albumId != null) t.dataset.album = it.albumId;
  if (it.wave) {
    const wv = el("div", "mwavebg");
    wv.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h2M7 8v8M11 4v16M15 7v10M19 10v4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
    wv.append(el("b", "", it.title));
    t.append(wv);
  } else t.append(mkImg(w >= 2 || h >= 2 ? it.img2x || it.img : it.img));
  if (it.badge) t.append(el("i", "mbadge", it.badge));
  const ov = el("div", "mtov");
  const tx = el("div", "mttx");
  // note — строка или части (каждая — свой узел: так их переводит i18n.js)
  if (it.note) { const sm = el("small"); [].concat(it.note).filter(Boolean).forEach((x, k) => { if (k) sm.append(" · "); sm.append(el("span", "", x)); }); tx.append(sm); }
  tx.append(el("b", "", it.title));
  if (it.sub) tx.append(el("span", "", it.sub));
  ov.append(tx);
  if (it.play) {
    const pb = el("button", "mplay"); pb.type = "button"; pb.innerHTML = ICON.play;
    pb.title = it.playTitle || "Слушать"; pb.setAttribute("aria-label", pb.title);
    // у играющей плитки кнопка — пауза и снова «играть» (кнопка плеера), а не запуск заново
    pb.onclick = (e) => { e.stopPropagation(); if (t.classList.contains("playing")) document.getElementById("play")?.click(); else it.play(); };
    ov.append(pb);
    t._pb = pb; t._pbTitle = pb.title;
  }
  t.append(ov);
  // трек, который уже играет: щелчок — пауза/продолжить (альбом и артист по щелчку открываются, как обычно)
  t.onclick = () => { if (it.id != null && t.classList.contains("playing")) document.getElementById("play")?.click(); else it.open(); };
  t.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); it.open(); } };
  return t;
}

// items: [{ img, img2x?, title, sub?, note?, badge?, wave?, id?, open(), play?(), playTitle? }]
//  img2x — обложка покрупнее для больших плиток; wave — плитка «Моя волна» без обложки (градиент стиля);
//  id — номер трека: плитка подсвечивается, пока он играет (как строка списка).
// Возвращает сетку; grid.add(items) — дописать плитки в конец (следующая страница поиска), узор продолжается.
function mosaic(items) {
  const grid = el("div", "mosaic");
  const tiles = [];
  let cols = 0;
  // размеры плиток под текущее число столбцов; хвост — по одной клетке
  const sizeAll = () => {
    if (!cols) return;
    const big = cols >= 6 ? 3 : 2;               // узкое окно: самая крупная плитка — 2×2
    const tail = tiles.length > TAIL * 2 ? tiles.length - TAIL : Infinity;
    tiles.forEach((t, i) => {
      const w = i >= tail ? 1 : Math.min(t._w, big, cols), h = i >= tail ? 1 : Math.min(t._h, big);
      t.style.gridColumn = `span ${w}`; t.style.gridRow = `span ${h}`;
    });
  };
  grid.add = (more) => {
    // дописывание не должно сдвигать прокрутку: плитки хвоста меняют размер, и окно могло отскочить
    const main = grid.closest(".main"), top = main?.scrollTop || 0;
    const frag = document.createDocumentFragment();
    for (const it of more) { const t = makeTile(it, tiles.length); tiles.push(t); frag.append(t); }
    grid.append(frag);
    sizeAll();
    markTiles();
    if (main && main.scrollTop < top) main.scrollTop = top;
  };
  // столбцы — по ширине сетки, клетки квадратные
  const fit = () => {
    const wpx = grid.clientWidth;
    if (!wpx) return;
    const c = Math.max(2, Math.floor((wpx + GAP) / (CELL + GAP)));
    grid.style.setProperty("--mcell", (wpx - GAP * (c - 1)) / c + "px");
    if (c === cols) return;
    cols = c;
    grid.style.setProperty("--mcols", String(c));
    sizeAll();
  };
  grid.add(items);
  const ro = new ResizeObserver(() => { if (!grid.isConnected) { ro.disconnect(); return; } requestAnimationFrame(fit); });
  ro.observe(grid);
  requestAnimationFrame(() => { fit(); markTiles(); });
  watch();
  return grid;
}
// играющая плитка: трек — по номеру, альбом — по альбому текущего трека. Подпись и кнопка у неё видны всегда,
// кнопка — пауза, пока звук идёт (core.js → markPlaying подсвечивает строки; плитки — здесь, по событиям ядра)
function markTiles() {
  const id = String(window.playingId ?? "");
  const cur = typeof current === "number" && current >= 0 ? queue?.[current] : null;
  const alb = String(cur?.albums?.[0]?.id ?? "");
  const paused = !window.audio || audio.paused;
  document.querySelectorAll(".mosaic .mtile").forEach((t) => {
    const on = !!id && ((t.dataset.id && t.dataset.id === id) || (!!alb && t.dataset.album === alb && !t.dataset.id));
    t.classList.toggle("playing", on);
    t.classList.toggle("paused", on && paused);
    const pb = t._pb;
    if (!pb) return;
    const want = on && !paused ? "pause" : "play";
    if (pb.dataset.ic !== want) {
      pb.dataset.ic = want; pb.innerHTML = ICON[want];
      pb.title = want === "pause" ? "Пауза" : t._pbTitle; pb.setAttribute("aria-label", pb.title);
    }
  });
}
// ядро (core/*.js, defer) может выполниться позже этого модуля — подписка при первой мозаике
let watching = false;
const watch = () => {
  if (watching || !window.Whisper?.on) return;
  watching = true;
  window.Whisper.on("track", () => markTiles());
  window.Whisper.on("playstate", () => markTiles());
};

// ---------- настройка: Интерфейс → Расположение ----------
function paint() {
  for (const [id, key] of [["mosView", "view"], ["mosShape", "shape"]]) {
    document.querySelectorAll(`#${id} .chip`).forEach((c) => {
      const on = c.dataset.v === st[key];
      c.classList.toggle("active", on); c.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  const row = document.getElementById("mosShapeRow");
  if (row) row.hidden = !mosaicOn();
}
function set(key, v) {
  if (st[key] === v && key !== "shape") return;
  st = { ...st, [key]: v };
  try { localStorage.setItem(KEY, JSON.stringify(st)); } catch {}
  paint();
  document.dispatchEvent(new CustomEvent("whisper:mosaic", { detail: { ...st } }));
}
for (const [id, key] of [["mosView", "view"], ["mosShape", "shape"]]) {
  document.querySelectorAll(`#${id} .chip`).forEach((c) => { c.type = "button"; c.onclick = () => set(key, c.dataset.v); });
}
paint();

export { mosaic, mosaicOn, markTiles };
