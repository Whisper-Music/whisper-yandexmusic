// «Мини-альбом»: 2–4 трека — этот трек и похожие на него (волна от трека, rotor track:<id>) — играют по кругу.
// Одним щелчком из меню трека (и «⋯» нижней панели): сам пункт — альбом прошлого размера (localStorage ym_adhd_n,
// по умолчанию 3), цифры справа — сразу нужного размера (и запоминаются).
// Очередь — со своим контекстом playCtx "adhd": modes.js крутит её по кругу (effRepeat = 1), пока не включён
// повтор одного трека; перемешивание работает как в альбоме. Играет этот трек — он продолжается с того же места.
// * Свой трек (по ссылке, с компьютера, обрезка): похожие ищутся по исходному треку обрезки, иначе — по названию
//   через поиск Яндекса. Похожих не нашлось — мини-альбом всё равно создаётся (из одного трека), дальше — вручную.
// * Пока играет мини-альбом, в меню любого трека — «Добавить в мини-альбом» / «Убрать из мини-альбома» (1…4 трека;
//   трек, который играет сейчас, не убирается — сначала переключи), а пункта «Мини-альбом 2 3 4» нет.
import { ICON, ym } from "../app/base.js";
import { closeTrackMenu, menuItem, showToast } from "../app/menu.js";
import { play } from "./core.js";
import { isShared, isStudio } from "./like.js";
import { updateModes } from "./modes.js";

const KEY = "ym_adhd_n", MAX = 4;
const W = window.Whisper;
const size = () => { const n = +localStorage.getItem(KEY); return n >= 2 && n <= MAX ? n : 3; };
const word = (n) => (n === 1 ? "1 трек" : n === 2 ? "2 трека" : n === 3 ? "3 трека" : "4 трека");
const yid = (id) => /^\d{1,15}$/.test(String(id ?? ""));
const on = () => !wave.on && playCtx === "adhd";
const inQueue = (t) => queue.findIndex((x) => String(x?.id) === String(t?.id));
let busy = false;

// название ролика → поисковый запрос: без «(Official Video)», [Lyrics], «feat.» и прочего шума
function query(t) {
  const artists = (t.artists || []).map((a) => a?.name).filter(Boolean).join(" ");
  const title = String(t.title || "").replace(/[([{][^)\]}]*[)\]}]/g, " ")
    .replace(/\b(official|video|audio|lyrics?|music|clip|hd|4k|remaster(ed)?|feat\.?|ft\.?)\b/gi, " ").replace(/\s+/g, " ").trim();
  return `${artists} ${title}`.trim().slice(0, 120);
}
// от какого трека Яндекса искать похожие: сам трек, исходник обрезки или первый найденный по названию
async function seedOf(t) {
  if (yid(t.id)) return String(t.id);
  if (yid(t.studio?.src)) return String(t.studio.src);
  const q = query(t);
  if (q.length < 2) return null;
  const r = await ym("search", { query: { text: q, type: "track", page: 0 } }).catch(() => null);
  const hit = r?.tracks?.results?.[0];
  return hit?.id ? String(hit.id) : null;
}
async function similar(t, seed, n) {
  if (!seed || n < 1) return [];
  const r = await ym("rotor_new", { json: { seeds: ["track:" + seed], includeTracksInResponse: true } }).catch(() => null);
  const banned = window.dislikedIds instanceof Set ? window.dislikedIds : new Set();
  const seen = new Set([String(t.id), seed]), out = [];
  for (const x of r?.sequence || []) {
    const tr = x?.track;
    if (!tr?.id || seen.has(String(tr.id)) || banned.has(String(tr.id)) || tr.available === false) continue;
    seen.add(String(tr.id)); out.push(tr);
    if (out.length >= n) break;
  }
  return out;
}

async function adhdAlbum(t, n = size()) {
  if (!t?.id || isShared(t.id)) return showToast("Из этого трека мини-альбом не собрать", 4000);
  if (busy) return;
  busy = true;
  try { localStorage.setItem(KEY, String(n)); } catch {}
  showToast(`Мини-альбом собирается: «${t.title}» и похожие…`, 0);
  try {
    const pick = await similar(t, await seedOf(t).catch(() => null), n - 1);
    const list = [t, ...pick];
    // этот трек уже играет — продолжить с того же места, а не с начала
    const same = String(queue[current]?.id) === String(t.id) && audio && !audio.paused;
    const at = same ? audio.currentTime || 0 : 0;
    wave.on = false; queue = list; playCtx = "adhd"; playAlbum = { id: "adhd", title: "Мини-альбом" };
    await play(0, at);
    updateModes();
    // похожих не нашлось — мини-альбом всё равно есть: из одного трека, остальное — «Добавить в мини-альбом»
    showToast(pick.length ? `Мини-альбом: ${word(list.length)} по кругу — «${t.title}» и похожие`
      : `Похожих не нашлось — мини-альбом из «${t.title}». Добавь треки: «Добавить в мини-альбом» в их меню`, pick.length ? 5000 : 8000, { kind: "ok" });
  } catch (e) {
    showToast("Не удалось собрать мини-альбом: " + (e?.message || e), 6000, { kind: "err" });
  } finally { busy = false; }
}

// ---------- правка играющего мини-альбома ----------
function addTo(t) {
  if (inQueue(t) >= 0) return showToast(`«${t.title}» уже в мини-альбоме`, 3000);
  if (queue.length >= MAX) return showToast(`В мини-альбоме уже ${MAX} трека — сначала убери один`, 4000);
  W.queue.add(t);
  showToast(`«${t.title}» добавлен в мини-альбом — теперь ${word(queue.length)}`, 4000, { kind: "ok" });
}
function removeFrom(t) {
  const i = inQueue(t);
  if (i < 0) return;
  if (i === current) return showToast("Этот трек играет сейчас — переключи на другой, потом убери", 4000);
  if (queue.length <= 1) return;
  W.queue.remove(i);
  showToast(`«${t.title}» убран из мини-альбома — осталось ${word(queue.length)}`, 4000, { kind: "ok" });
}

// пункты меню трека
function adhdMenu(t) {
  if (!t?.id || isShared(t.id) || window.tmenuHidden?.("Мини-альбом")) return;
  if (!yid(t.id) && !isStudio(t.id)) return;
  // играет мини-альбом — только правка его состава
  if (on()) {
    if (inQueue(t) >= 0) { if (queue.length > 1) menuItem(ICON.remove || "", "Убрать из мини-альбома", () => removeFrom(t)); }
    else menuItem(ICON.plus || ICON.playNext || "", "Добавить в мини-альбом", () => addTo(t));
    return;
  }
  const b = menuItem(ICON.repeat || "", "Мини-альбом", () => adhdAlbum(t));
  if (!b?.isConnected) return;
  b.title = `Мини-альбом по кругу: этот трек и похожие (${word(size())})`;
  const box = document.createElement("span");
  box.className = "madhd";
  for (const n of [2, 3, 4]) {
    const c = document.createElement("span");
    c.className = "madhdn" + (n === size() ? " on" : "");
    c.textContent = String(n);
    c.title = `Собрать из ${word(n)}`;
    c.setAttribute("role", "button");
    c.addEventListener("click", (e) => { e.stopPropagation(); e.preventDefault(); closeTrackMenu(); adhdAlbum(t, n); });
    box.append(c);
  }
  b.append(box);
}

export { adhdAlbum, adhdMenu };
// меню трека (trackmenu.js) и командная строка зовут через window — без обратного import
Object.assign(window, { adhdAlbum, adhdMenu });
