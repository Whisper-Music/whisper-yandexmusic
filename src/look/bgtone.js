// Тон фона для своих тем: светлый фон или тёмный — чтобы тема сама поменяла цвет текста (на светлом — тёмный,
// на тёмном — светлый). Пример — тема Japan: светлая «бумага» с тёмным текстом, а со своими тёмными обоями
// буквы пропадали.
// * Включается только у темы, чей CSS этим пользуется: :root[data-bg-tone="dark|light"] или var(--bg-lum)
//   (theme.js → setHooks → themeHooks[id].tone). У остальных стилей фон не меряется, атрибута нет.
// * Что меряется: обои стиля (у видеообоев — кадр-заставка), при фоне по обложке — обложка. Поверх учитывается
//   затемнение (--dim). Картинки нет — цвет фона страницы.
// * Пользователь может выбрать сам: «Настроить тему…» → «Текст под фон» (cfg.s[стиль].tone = "light" | "dark";
//   нет поля — авто).
// На <html>: data-bg-tone="light|dark" и --bg-lum (0…1 — светлота L*/100 с учётом затемнения).
// Зовётся из applyHooks (config.js) — то есть при каждой смене стиля, фона, затемнения и обложки. Картинка
// разбирается один раз (кэш по адресу), дальше — только арифметика.
import { bgPosters, curBg, curBgVideo, hook } from "./config.js";

const cache = new Map();          // адрес картинки → Float32Array яркостей (Y) или null, пока грузится
let prevTone = "";

// Y (линейная яркость) → светлота L* 0…100: так «на глаз» и пороги ровнее
const lstar = (y) => (y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y);
const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const yOf = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);

async function measure(url) {
  cache.set(url, null);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const S = 32, c = document.createElement("canvas"); c.width = c.height = S;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0, S, S);
    const d = g.getImageData(0, 0, S, S).data, ys = new Float32Array(S * S);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) ys[j] = yOf(d[i], d[i + 1], d[i + 2]);
    cache.set(url, ys);
  } catch { cache.delete(url); return; }
  while (cache.size > 12) cache.delete(cache.keys().next().value);
  applyBgTone();
}

// чем измерять: обложка (фон по обложке), кадр видеообоев, обои; нет ничего — цвет фона страницы
function source() {
  if (cfg.dyn === true) {
    const u = document.querySelector("#dynBg.ready .dyn-l.on")?.dataset.url;
    if (u) return { url: u, k: 0.62 };        // фон по обложке сам темнее обложки: приглушение и виньетка (09h-dynbg.css)
  }
  if (curBgVideo()) return bgPosters[cfg.style] ? { url: bgPosters[cfg.style], k: 1 } : null;
  return curBg() ? { url: curBg(), k: 1 } : null;
}

function bodyLum() {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(getComputedStyle(document.body).backgroundColor || "");
  return m ? lstar(yOf(+m[1], +m[2], +m[3])) : null;
}

function applyBgTone() {
  const de = document.documentElement;
  if (!hook("tone")) {
    if (de.dataset.bgTone) { delete de.dataset.bgTone; de.style.removeProperty("--bg-lum"); prevTone = ""; }
    return;
  }
  const dim = Math.min(1, Math.max(0, parseFloat(de.style.getPropertyValue("--dim")) || 0));
  let L = null;
  const src = source();
  if (src) {
    const ys = cache.get(src.url);
    if (ys === undefined) { measure(src.url); }
    if (ys) { let s = 0; const k = src.k * (1 - dim); for (const y of ys) s += lstar(y * k); L = s / ys.length; }
  }
  if (L == null && !src) { const b = bodyLum(); if (b != null) L = b * (1 - dim * 0.5); }
  const own = cfg.s[cfg.style]?.tone;
  let tone = own === "light" || own === "dark" ? own : "";
  if (!tone && L != null) {
    // между порогами — как было: обложки соседних треков не дёргают текст туда-сюда
    tone = L >= 60 ? "light" : L <= 48 ? "dark" : prevTone || (L >= 54 ? "light" : "dark");
  }
  if (!tone) return;                    // картинка ещё разбирается — оставляем прошлый тон (или тот, что с запуска)
  prevTone = tone;
  if (de.dataset.bgTone !== tone) de.dataset.bgTone = tone;
  if (L != null) de.style.setProperty("--bg-lum", (L / 100).toFixed(2));
}

export { applyBgTone };
window.applyBgTone = applyBgTone;
