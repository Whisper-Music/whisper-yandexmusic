// Свои шрифты для интерфейса: файлы .ttf / .otf и zip-архивы с ними (Оформление → Шрифт → «Добавить шрифт…» или
// просто перетащить в окно). Шрифт проверяется здесь же (заголовок sfnt, таблица name — имя семейства, OS/2 — насыщенность
// и курсив), хранится в IndexedDB Blob-ом (ключ ufont:<16 hex — начало SHA-256 файла>, повтор того же файла не дублируется),
// список — localStorage ym_fonts_user [{ id, family, weight, italic, file, size, at }]. В страницу шрифт попадает через
// FontFace из байтов — ни сети, ни файлов на диске (CSP font-src это и так разрешает: blob/data не нужны).
// Резервная копия (backup.js) берёт и записи ufont:*, и список.
// ES-модуль: его импортирует look/uifont.js (выбор шрифта) и вешает window.fontDrop для перетаскивания (look/bg.js).
import { IDB } from "./bg.js";
import { isZip, zipNames, zipRead } from "../app/unzip.js";

const LIST_KEY = "ym_fonts_user";
const MAX_FONT = 30 * 1048576, MAX_ZIP = 100 * 1048576, MAX_ZIP_FONTS = 60, MAX_TOTAL = 200 * 1048576, MAX_FACES = 300;
const FONT_RE = /\.(ttf|otf)$/i;
const okFamily = (n) => typeof n === "string" && n.length > 0 && n.length <= 120 && !/["\\<>{};\n\r]/.test(n);

let list = load();
function load() {
  try {
    const v = JSON.parse(localStorage.getItem(LIST_KEY) || "[]");
    return Array.isArray(v) ? v.filter((x) => x && /^[0-9a-f]{16}$/.test(x.id) && okFamily(x.family)) : [];
  } catch { return []; }
}
const save = () => { try { localStorage.setItem(LIST_KEY, JSON.stringify(list)); } catch {} };

// ---------- разбор шрифта ----------
// sfnt: TrueType (0x00010000, «true») или OpenType с CFF («OTTO»). Всё читается через DataView — выход за границы
// бросает RangeError, и такой файл просто не считается шрифтом.
function readName(dv, off, len) {
  const count = dv.getUint16(off + 2), strs = off + dv.getUint16(off + 4);
  let best = null, score = -1;
  for (let i = 0; i < Math.min(count, 2000); i++) {
    const r = off + 6 + i * 12;
    const pid = dv.getUint16(r), eid = dv.getUint16(r + 2), lang = dv.getUint16(r + 4), nid = dv.getUint16(r + 6);
    const n = dv.getUint16(r + 8), o = dv.getUint16(r + 10);
    if (nid !== 1 && nid !== 16) continue;               // 16 — «типографское» семейство (без Bold/Italic в имени), 1 — обычное
    if (strs + o + n > off + len + 65536 || strs + o + n > dv.byteLength) continue;
    const s = (nid === 16 ? 10 : 0) + (pid === 3 ? (lang === 0x409 ? 4 : 3) : pid === 0 ? 2 : 1);
    if (s <= score) continue;
    let text = "";
    if (pid === 3 || pid === 0) { for (let k = 0; k + 1 < n; k += 2) text += String.fromCharCode(dv.getUint16(strs + o + k)); }
    else if (pid === 1 && eid === 0) { for (let k = 0; k < n; k++) text += String.fromCharCode(dv.getUint8(strs + o + k)); }
    else continue;
    text = text.replace(/[\u0000-\u001f"\\<>{};]/g, "").trim();
    if (text) { best = text; score = s; }
  }
  return best;
}
function fontInfo(u8) {
  try {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const ver = dv.getUint32(0);
    if (ver !== 0x00010000 && ver !== 0x4f54544f && ver !== 0x74727565) return null;
    const n = dv.getUint16(4);
    if (n < 1 || n > 200) return null;
    let name = null, os2 = null;
    for (let i = 0; i < n; i++) {
      const r = 12 + i * 16, tag = dv.getUint32(r), off = dv.getUint32(r + 8), len = dv.getUint32(r + 12);
      if (off + len > u8.length) return null;
      if (tag === 0x6e616d65) name = [off, len];          // 'name'
      else if (tag === 0x4f532f32) os2 = [off, len];      // 'OS/2'
    }
    if (!name) return null;
    const family = readName(dv, name[0], name[1]);
    if (!okFamily(family)) return null;
    let weight = 400, italic = false;
    if (os2 && os2[1] >= 64) {
      const w = dv.getUint16(os2[0] + 4);
      if (w >= 1 && w <= 1000) weight = w < 100 ? w * 100 : w;      // старые шрифты пишут 1…9
      italic = !!(dv.getUint16(os2[0] + 62) & 1);
    }
    return { family, weight, italic };
  } catch { return null; }
}

// ---------- zip ----------
// Разбор — общий app/unzip.js (он же у плагинов); здесь свои потолки и слова: берём только .ttf/.otf.
async function zipFonts(b) {
  const files = [];
  let total = 0;
  for (const z of zipNames(b)) {
    if (z.name.endsWith("/") || /(^|\/)(__MACOSX|\.)/.test(z.name) || !FONT_RE.test(z.name)) continue;
    if (files.length >= MAX_ZIP_FONTS) break;
    if (z.size > MAX_FONT) continue;
    total += z.size;
    if (total > MAX_TOTAL) throw new Error("шрифты в архиве слишком большие");
    const data = await zipRead(b, z);
    if (data) files.push({ name: z.name.split("/").pop(), bytes: data });
  }
  return files;
}
// zip темы (в нём theme.wmt) — это не шрифты: такой отдаём теме
const isThemeZip = (b) => { try { return zipNames(b).some((z) => /(^|\/)theme\.wmt$/i.test(z.name)); } catch { return false; } };

// ---------- хранение и подключение ----------
const faces = new Map();           // id → FontFace, уже добавленный в document.fonts
async function hashId(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d.subarray(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function register(meta) {
  if (faces.has(meta.id)) return faces.get(meta.id);
  const rec = await IDB.get("ufont:" + meta.id).catch(() => null);
  const bytes = rec instanceof Blob ? await rec.arrayBuffer() : rec?.bytes || null;
  if (!bytes) return null;
  const ff = new FontFace(meta.family, bytes, { weight: String(meta.weight || 400), style: meta.italic ? "italic" : "normal" });
  await ff.load();
  document.fonts.add(ff);
  faces.set(meta.id, ff);
  return ff;
}
// все начертания семейства (выбранный шрифт — при запуске; весь список — когда открыт выбор шрифта)
const registerFamily = (family) => Promise.allSettled(list.filter((x) => x.family === family).map(register));
const registerAll = () => Promise.allSettled(list.map(register));
// семейства по алфавиту: [{ family, count, size }]
function userFamilies() {
  const m = new Map();
  for (const x of list) { const f = m.get(x.family) || { family: x.family, count: 0, size: 0 }; f.count++; f.size += x.size || 0; m.set(x.family, f); }
  return [...m.values()].sort((a, b) => a.family.localeCompare(b.family, "ru", { sensitivity: "base" }));
}
async function removeFamily(family) {
  const gone = list.filter((x) => x.family === family);
  list = list.filter((x) => x.family !== family); save();
  for (const x of gone) {
    const ff = faces.get(x.id); if (ff) { document.fonts.delete(ff); faces.delete(x.id); }
    await IDB.del("ufont:" + x.id).catch(() => {});
  }
}

// файлы → { added: [семейства], skipped: [«имя: почему»] }. files: [{ name, bytes: Uint8Array }]
async function addFiles(files) {
  const added = new Set(), skipped = [];
  let total = list.reduce((s, x) => s + (x.size || 0), 0);
  const queue = [];
  for (const f of files) {
    const b = f.bytes;
    if (isZip(b)) {
      if (b.length > MAX_ZIP) { skipped.push(`${f.name}: архив больше ${MAX_ZIP / 1048576} МБ`); continue; }
      try {
        const inner = await zipFonts(b);
        if (!inner.length) skipped.push(`${f.name}: в архиве нет шрифтов .ttf или .otf`);
        queue.push(...inner);
      } catch (e) { skipped.push(`${f.name}: ${e?.message || e}`); }
    } else queue.push(f);
  }
  for (const f of queue) {
    if (f.bytes.length > MAX_FONT) { skipped.push(`${f.name}: больше ${MAX_FONT / 1048576} МБ`); continue; }
    const info = fontInfo(f.bytes);
    if (!info) { skipped.push(`${f.name}: это не шрифт .ttf или .otf (или файл повреждён)`); continue; }
    const id = await hashId(f.bytes);
    if (list.some((x) => x.id === id)) { added.add(info.family); continue; }        // уже есть — просто ещё раз
    if (list.length >= MAX_FACES) { skipped.push(`${f.name}: своих шрифтов уже ${MAX_FACES}`); continue; }
    if (total + f.bytes.length > MAX_TOTAL) { skipped.push(`${f.name}: свои шрифты заняли бы больше ${MAX_TOTAL / 1048576} МБ`); continue; }
    const meta = { id, ...info, file: String(f.name).slice(0, 120), size: f.bytes.length, at: Date.now() };
    try {
      // Blob, а не ArrayBuffer в объекте: резервная копия (backup.js) кладёт Blob отдельным файлом
      await IDB.set("ufont:" + id, new Blob([f.bytes], { type: /\.otf$/i.test(f.name) ? "font/otf" : "font/ttf" }));
      list.push(meta); save();
      await register(meta);
      total += f.bytes.length;
      added.add(info.family);
    } catch (e) {
      list = list.filter((x) => x.id !== id); save();
      await IDB.del("ufont:" + id).catch(() => {});
      skipped.push(`${f.name}: шрифт не загрузился (${e?.message || e})`);
    }
  }
  return { added: [...added], skipped };
}

// ---------- перетаскивание в окно (look/bg.js → window.fontDrop) ----------
// .ttf / .otf — сразу; один .zip — если в нём шрифты (zip темы с theme.wmt уходит теме, прочий — тоже теме: там скажут)
let onAdded = null;
function setup(cb) { onAdded = cb; }
window.fontDrop = (files) => {
  const all = Array.isArray(files) ? files : [];
  const fonts = all.filter((x) => FONT_RE.test(String(x.name)));
  const zip = !fonts.length && all.length === 1 && /\.zip$/i.test(String(all[0].name)) ? all[0] : null;
  if (!fonts.length && !zip) return false;
  const invoke = window.__TAURI__.core.invoke;
  if (zip) {
    (async () => {
      let bytes;
      try { bytes = new Uint8Array(await invoke("bg_read", { id: zip.id, kind: "font" })); }
      catch (e) { onAdded?.({ added: [], skipped: [`${zip.name}: ${e?.message || e}`] }); return; }
      if (isThemeZip(bytes) && window.wmtImportBytes) { window.wmtImportBytes(bytes); return; }
      onAdded?.(await addFiles([{ name: zip.name, bytes }]));
    })();
    return true;
  }
  (async () => {
    const got = [], skipped = [];
    for (const f of fonts.slice(0, MAX_ZIP_FONTS)) {
      try { got.push({ name: f.name, bytes: new Uint8Array(await invoke("bg_read", { id: f.id, kind: "font" })) }); }
      catch (e) { skipped.push(`${f.name}: ${e?.message || e}`); }
    }
    const r = await addFiles(got);
    r.skipped.unshift(...skipped);
    onAdded?.(r);
  })();
  return true;
};

export { userFamilies, addFiles, removeFamily, registerFamily, registerAll, setup as userFontsSetup, okFamily };
