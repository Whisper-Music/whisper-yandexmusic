// День и ночь: одна кнопка делает из текущего стиля его пару — светлую, если стиль тёмный, и тёмную, если светлый.
// Кнопки: в заголовке окна (#toneBtn), в «Цветах и шрифте» (#toneSet), в меню по правому щелчку (рядом с последними
// стилями — tmenu.js), в командной строке (palette.js). Выбор свой у каждого стиля: cfg.s[стиль].flip.
//
// Как: стиль не перерисовывается по отдельности. Берутся все его правила — файлы look/styles и остальные .css, CSS своих
// тем и всё прочее из DynCss, «Тонкая настройка цветов» — и у каждого цвета в них светлота меняется на противоположную
// (OKLab: оттенок и насыщенность те же). Обложки, обои и картинки не трогаются: меняются правила, а не пиксели.
// Копии правил — с теми же селекторами и важностью — подключаются последними (DynCss: toneBase, toneCc — после ccStyle)
// и выигрывают по порядку. Копируются ВСЕ цветовые объявления правила, даже без цвета внутри (var(--accent)): иначе
// копия раннего правила перебила бы позднее правило оригинала, которое копии не получило.
// toneBase — файлы и CSS тем (строится редко, кэш по файлу и по ключу DynCss), toneCc — «Тонкая настройка», цвета,
// которые приложение ставит на <html> из JS (loInk у Lolitta), основной и второй цвета — пересобирается часто (пипетка).
// Основной и второй цвета меняют светлоту вместе со всеми: темы красят ими целые панели (жёлтая полоса плеера у «Киракиры»)
// и пишут поверх тёмным — оставь их как есть, и пара «тёмное на жёлтом» станет «светлое на жёлтом». Оттенок остаётся.
// Тёмный ли стиль — по цвету текста без переворота (замер один раз на стиль).
import { $, DynCss, btnHi, onAccent, relLum } from "../app/base.js";
import { saveCfg } from "./config.js";

const OWN = new Set(["toneBase", "toneCc"]);
const flipOn = () => !!cfg?.s?.[cfg.style]?.flip;
const darkOf = new Map();         // data-style → стиль тёмный (замер без переворота)
const fileCache = new Map();      // href + направление → копия правил
const dynCache = new Map();       // ключ DynCss → { src, dir, out }
let dir = "light";                // куда переворачиваем: light — делаем светлым (стиль тёмный)

// ---------- цвет ----------
const lin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const gam = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
function toLab(rgb) {
  const [r, g, b] = rgb.map((v) => lin(v / 255));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromLab([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3,
    s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}
const labL = (rgb) => toLab(rgb)[0];
// Светлота наоборот. Кривые подобраны так, чтобы фон новой пары был по-настоящему светлым (или тёмным), а не серым:
// тёмный фон L 0,15 → 0,92, светлый текст 0,95 → 0,23; светлый фон 0,97 → 0,26, тёмный текст 0,2 → 0,86.
function flipRgb(rgb) {
  const [L, a, b] = toLab(rgb);
  const L2 = dir === "light" ? 1 - 0.82 * Math.max(0, L) ** 1.25 : 0.18 + 0.8 * Math.max(0, 1 - L) ** 0.7;
  let k = 1, out = fromLab([L2, a, b]);
  // не помещается в sRGB — убавляем насыщенность, оттенок тот же
  for (let i = 0; i < 14 && !out.every((v) => v > -1e-4 && v < 1.0001); i++) { k *= 0.82; out = fromLab([L2, a * k, b * k]); }
  return out.map((v) => Math.round(gam(Math.min(1, Math.max(0, v))) * 255));
}
const NAMED = { white: [255, 255, 255], black: [0, 0, 0], silver: [192, 192, 192], gray: [128, 128, 128], grey: [128, 128, 128],
  whitesmoke: [245, 245, 245], snow: [255, 250, 250], ivory: [255, 255, 240], gainsboro: [220, 220, 220] };
// rgba(15, 10, 32, var(--panel-a)) — прозрачность бывает переменной или calc(…): скобки внутри — до двух уровней
const NEST = "(?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*";
const COLOR_RE = new RegExp(`#[0-9a-f]{8}\\b|#[0-9a-f]{6}\\b|#[0-9a-f]{3,4}\\b|rgba?\\(${NEST}\\)|hsla?\\(${NEST}\\)|` +
  "(?<![\\w-])(?:white|black|silver|gr[ae]y|whitesmoke|snow|ivory|gainsboro)(?![\\w-])", "gi");
// части rgb()/hsl(): разделители — запятая, пробел, «/» вне скобок
function parts(s) {
  const out = [];
  let depth = 0, cur = "";
  for (const c of s) {
    if (c === "(") depth++;
    else if (c === ")") depth--;
    if (depth === 0 && /[\s,/]/.test(c)) { if (cur) out.push(cur); cur = ""; } else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}
const num = (s, max) => (s.endsWith("%") ? (parseFloat(s) / 100) * max : parseFloat(s));
function hsl2rgb(h, s, l) {
  const f = (n) => { const k = (n + h / 30) % 12, a = s * Math.min(l, 1 - l); return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)].map((v) => Math.round(v * 255));
}
// цвет из CSS → [r, g, b, a] или null (что-то незнакомое — тогда не трогаем); a — число или как есть (var(…), calc(…))
function parse(tok) {
  const t = tok.toLowerCase();
  if (t[0] === "#") {
    let h = t.slice(1);
    if (h.length <= 4) h = [...h].map((c) => c + c).join("");
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
  }
  if (NAMED[t]) return [...NAMED[t], 1];
  const p = parts(tok.slice(tok.indexOf("(") + 1, -1));
  if (p.length < 3 || p.length > 4 || p.slice(0, 3).some((x) => !/^[-+.\d]/.test(x))) return null;
  const a = p[3] == null ? 1 : /^[-+.\d]/.test(p[3]) ? Math.min(1, Math.max(0, num(p[3], 1))) : p[3];
  if (t.startsWith("rgb")) return [num(p[0], 255), num(p[1], 255), num(p[2], 255), a].map((v, i) => (i < 3 ? Math.min(255, Math.max(0, v)) : v));
  const h = parseFloat(p[0]) * (/turn$/.test(p[0]) ? 360 : /rad$/.test(p[0]) ? 180 / Math.PI : 1);
  return [...hsl2rgb(((h % 360) + 360) % 360, num(p[1], 1), num(p[2], 1)), a];
}
const fmt = ([r, g, b], a) => (typeof a === "string" ? `rgba(${r}, ${g}, ${b}, ${a})` : a >= 1 ? "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("") : `rgba(${r}, ${g}, ${b}, ${+a.toFixed(3)})`);
// keepDark — тени: тёмная тень остаётся тёмной и на светлом фоне (иначе пропадает объём)
function flipColors(text, keepDark) {
  return text.replace(COLOR_RE, (tok) => {
    const c = parse(tok);
    if (!c) return tok;
    if (keepDark && labL(c.slice(0, 3)) < 0.4) return tok;
    return fmt(flipRgb(c.slice(0, 3).map(Math.round)), c[3]);
  });
}
// значение целиком: url(…) не трогаем, кроме встроенных SVG-значков — у них цвета внутри (fill='%23fff')
const URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
function flipValue(v, keepDark) {
  let out = "", i = 0;
  for (const m of v.matchAll(URL_RE)) {
    out += flipColors(v.slice(i, m.index), keepDark);
    const raw = m[1] ?? m[2] ?? m[3] ?? "";
    if (/^data:image\/svg\+xml(?!;base64)/i.test(raw)) {
      const at = raw.indexOf(",");
      let body = raw.slice(at + 1);
      try { body = decodeURIComponent(body); } catch {}
      out += `url("${raw.slice(0, at + 1)}${encodeURIComponent(flipColors(body, false))}")`;
    } else out += m[0];
    i = m.index + m[0].length;
  }
  return out + flipColors(v.slice(i), keepDark);
}

// ---------- правила ----------
// какие свойства копируются: всё, что может нести цвет (размеры рамок и радиусы — нет)
const COLOR_PROP = /^(--|color$|background|border(?!.*(radius|width|style|spacing|collapse))|outline(?!-(width|style|offset))|box-shadow|text-shadow|fill$|stroke$|caret-color|accent-color|column-rule|text-decoration|text-emphasis|filter$|scrollbar-color|-webkit-text-fill-color|-webkit-text-stroke|stop-color|flood-color|lighting-color|-webkit-tap-highlight-color)/;
const SHADOW = /^(box-shadow|filter)$/;
// cssText → [[свойство, значение, важно]] (точка с запятой внутри скобок и кавычек — не разделитель)
function decls(text) {
  const out = [];
  let depth = 0, q = "", start = 0;
  const push = (s) => {
    const at = s.indexOf(":");
    if (at < 0) return;
    const prop = s.slice(0, at).trim();
    let val = s.slice(at + 1).trim();
    const imp = /!\s*important\s*$/i.test(val);
    if (imp) val = val.replace(/!\s*important\s*$/i, "").trim();
    if (prop) out.push([prop, val, imp]);
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = ""; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === ";" && depth <= 0) { push(text.slice(start, i)); start = i + 1; }
  }
  push(text.slice(start));
  return out;
}
const declText = (list) => list.map(([p, v, imp]) => `${p}: ${v}${imp ? " !important" : ""}`).join("; ");
function copyStyle(style, all) {
  const list = [];
  let changed = false;
  for (const [p, v, imp] of decls(style.cssText)) {
    if (!all && !COLOR_PROP.test(p)) continue;
    const nv = flipValue(v, SHADOW.test(p));
    if (nv !== v) changed = true;
    list.push([p, nv, imp]);
  }
  return { list, changed };
}
// превью стилей (карточки в «Оформлении», кружки в меню) показывают стиль как есть — их не перекрашиваем
const KEEP_SEL = /\.sprev|\.sp-[\w-]+|\.mthemeprev/;
function flipRules(rules, out) {
  for (const r of rules) {
    if (r instanceof CSSStyleRule) {
      if (KEEP_SEL.test(r.selectorText)) continue;
      const { list } = copyStyle(r.style, false);
      if (list.length) out.push(`${r.selectorText} { ${declText(list)} }`);
    } else if (r instanceof CSSMediaRule || r instanceof CSSSupportsRule || (window.CSSContainerRule && r instanceof CSSContainerRule)
      || (window.CSSLayerBlockRule && r instanceof CSSLayerBlockRule && r.name)) {
      const inner = [];
      flipRules(r.cssRules, inner);
      if (!inner.length) continue;
      const head = r instanceof CSSMediaRule ? "@media " + r.media.mediaText : r instanceof CSSSupportsRule ? "@supports " + r.conditionText
        : window.CSSContainerRule && r instanceof CSSContainerRule ? "@container " + r.conditionText : "@layer " + r.name;
      out.push(`${head} { ${inner.join("\n")} }`);
    } else if (r instanceof CSSKeyframesRule) {
      // анимация цвета (свечение «Неона»): та же анимация с тем же именем позже — главнее; копируется целиком
      let changed = false;
      const frames = [...r.cssRules].map((k) => { const c = copyStyle(k.style, true); changed ||= c.changed; return `${k.keyText} { ${declText(c.list)} }`; });
      if (changed) out.push(`@keyframes ${CSS.escape(r.name)} { ${frames.join(" ")} }`);
    }
  }
  return out;
}
function flipSheet(sheet) {
  let rules;
  try { rules = sheet?.cssRules; } catch { return ""; }
  return rules ? flipRules(rules, []).join("\n") : "";
}

// ---------- сборка ----------
const bodyRgb = () => {
  const m = /rgba?\(([\d.]+),?\s*([\d.]+),?\s*([\d.]+)/.exec(getComputedStyle(document.body).color);
  return m ? [+m[1], +m[2], +m[3]] : [255, 255, 255];
};
// стиль тёмный, если его текст светлый
const measureDark = () => relLum(bodyRgb()) > 0.4;
function styleIsDark() {
  const ds = document.documentElement.dataset.style || cfg.style;
  if (!flipOn()) { const d = measureDark(); darkOf.set(ds, d); return d; }
  if (!darkOf.has(ds)) {
    // замер без переворота: копии на мгновение снимаются (раз на стиль)
    for (const k of OWN) DynCss.set(k, "");
    darkOf.set(ds, measureDark());
  }
  return darkOf.get(ds);
}
function baseCss() {
  const parts = [], dynLinks = new Set(DynCss.entries().map((e) => e[3]).filter(Boolean));
  for (const sh of document.styleSheets) {
    if (!sh.href || dynLinks.has(sh.ownerNode)) continue;
    const key = sh.href + "|" + dir;
    if (!fileCache.has(key)) fileCache.set(key, flipSheet(sh));
    parts.push(fileCache.get(key));
  }
  for (const [key, sheet, src] of DynCss.entries()) {
    if (OWN.has(key) || key === "ccStyle" || !src) continue;
    const c = dynCache.get(key);
    if (c && c.src === src && c.dir === dir) { parts.push(c.out); continue; }
    const out = flipSheet(sheet);
    dynCache.set(key, { src, dir, out });
    parts.push(out);
  }
  return parts.join("\n");
}
// «Тонкая настройка», цвета из JS на <html> и основной/второй цвета
function ccCss() {
  const sheet = DynCss.entries().find((e) => e[0] === "ccStyle");
  const out = [sheet ? flipSheet(sheet[1]) : ""];
  const rs = document.documentElement.style, vars = [];
  for (let i = 0; i < rs.length; i++) {
    const n = rs[i];
    if (!n.startsWith("--") || /^--(accent2?|on-accent|on-accent-shadow|boot-.*|bg-image|drop-img)$/.test(n)) continue;
    const v = rs.getPropertyValue(n), nv = flipValue(v, false);
    if (nv !== v) vars.push(`${n}: ${nv} !important`);
  }
  // основной и второй цвета — тоже наоборот по светлоте (см. шапку); текст на кнопках второго цвета подбирается заново
  const keep = (hex) => { const c = parse(hex || ""); return c ? fmt(flipRgb(c.slice(0, 3)), 1) : null; };
  const a = rs.getPropertyValue("--accent").trim(), b = rs.getPropertyValue("--accent2").trim();
  const na = keep(a), nb = keep(b);
  if (na) vars.push(`--accent: ${na} !important`);
  if (nb) {
    vars.push(`--accent2: ${nb} !important`);
    const oa = onAccent(btnHi(nb), nb);
    vars.push(`--on-accent: ${oa.color} !important`);
  }
  vars.push(`color-scheme: ${dir}`);
  out.push(`:root:root:root:root:root:root { ${vars.join("; ")} }`);
  return out.join("\n");
}

let dirty = new Set(), queued = false, wasOn = false;
function flush() {
  queued = false;
  const keys = dirty; dirty = new Set();
  const root = document.documentElement;
  if (!flipOn()) {
    if (wasOn) { for (const k of OWN) DynCss.remove(k); root.classList.remove("tone-flip"); delete root.dataset.tone; wasOn = false; window.saveBoot?.(); }
    paint();
    return;
  }
  const d = styleIsDark() ? "light" : "dark";
  const all = !wasOn || d !== dir || [...keys].some((k) => k !== "ccStyle");
  dir = d;
  try {
    if (all) DynCss.set("toneBase", baseCss());
    DynCss.set("toneCc", ccCss());
  } catch (e) { console.error("день/ночь:", e); }
  root.classList.add("tone-flip");
  root.dataset.tone = dir;           // светлая или тёмная пара сейчас — для CSS тем
  wasOn = true;
  paint();
  window.saveBoot?.();               // «шторка» при следующем запуске — уже цветом новой пары
}
function schedule(key) {
  if (OWN.has(key)) return;
  dirty.add(key);
  if (!queued) { queued = true; queueMicrotask(flush); }
}
DynCss.watch(schedule);

// ---------- кнопки ----------
const MOON = (s = 14) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" aria-hidden="true"><path fill="currentColor" d="M20.7 14.6A8.5 8.5 0 0 1 9.4 3.3a8.5 8.5 0 1 0 11.3 11.3z"/></svg>`;
const SUN = (s = 14) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" aria-hidden="true"><circle cx="12" cy="12" r="4.2" fill="currentColor"/><path d="M12 2.5v2.6M12 18.9v2.6M2.5 12h2.6M18.9 12h2.6M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
// сейчас на экране тёмное — кнопка предлагает день, и наоборот
const shownDark = () => { try { return styleIsDark() !== flipOn(); } catch { return true; } };
const toneLabel = () => (shownDark() ? "Дневной режим" : "Ночной режим");
const toneIcon = (size) => (shownDark() ? SUN : MOON)(size);
function paint() {
  const label = toneLabel(), icon = toneIcon();
  const tb = $("#toneBtn");
  if (tb) { tb.innerHTML = icon; tb.title = shownDark() ? "Дневной режим — цвета стиля станут светлыми" : "Ночной режим — цвета стиля станут тёмными"; tb.setAttribute("aria-label", label); }
  const sb = $("#toneSet");
  if (sb) { sb.innerHTML = toneIcon(16); sb.append(document.createTextNode(label)); sb.classList.toggle("on", flipOn()); }
}
function toneToggle() {
  const s = cfg.s[cfg.style];
  if (!s) return;
  if (!flipOn()) styleIsDark();       // замер исходного стиля — до переворота
  s.flip = !s.flip;
  if (!s.flip) delete s.flip;
  saveCfg();
  schedule("toggle");
}
for (const id of ["#toneBtn", "#toneSet"]) $(id)?.addEventListener("click", (e) => { e.stopPropagation(); toneToggle(); });
// стиль сменился без DynCss (встроенный без своих цветов) — подпись всё равно обновится при applyCfg → ccStyle

export { toneToggle, toneLabel, toneIcon };
// tmenu.js и palette.js зовут через window (без обратного import в config)
Object.assign(window, { toneToggle, toneLabel, toneIcon });
