// Свои треки на диске (studio.rs, номера studio-<32 hex>): обрезки, свои файлы, треки по ссылке, замены треков Яндекса.
// Раньше этим владела «Студия»; теперь редактор — плагин (Whisper-Music/whisper-plugins, plugins/studio), а сами треки —
// часть приложения: они в «Лайках», «Скачанных», очереди и плейлистах, синхронизируются через архив (libsync.js)
// и играют без всяких плагинов. Плагины с разрешением «library» получают список и сохраняют обрезки через app/plugins.js.
// Лайк у своего трека локальный (player/like.js → isLiked / toggleLike). «Поделиться через архив» — library/ownshare.js.
import { invoke, lsJSON } from "../app/base.js";
import { modal, showToast } from "../app/menu.js";
import { likesStudioChanged } from "../pages/likes.js";
import { isStudio, refreshHearts } from "../player/like.js";
import { saveShared, share, shareSetup, sharedAll, sharing } from "./ownshare.js";

const ICO = {
  share: '<svg viewBox="0 0 24 24" width="18" height="18"><circle cx="18" cy="5" r="2.6" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="6" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="18" cy="19" r="2.6" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.3 10.8l7.4-4.4M8.3 13.2l7.4 4.4" stroke="currentColor" stroke-width="1.8"/></svg>',
  file: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  edit: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 20h4L19 9l-4-4L4 16z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
  del: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
const err = (e) => String(e?.message || e || "ошибка");
const toast = (t, ms, o) => showToast(t, ms, o);
const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };

let items = [];
let loaded = false;
const byId = (id) => items.find((x) => x.id === id);
// трек для плеера и очереди — в том же виде, что треки Яндекса (обложка, исполнители — от исходника)
const toRaw = (it) => ({
  id: it.id, title: it.title, durationMs: it.durationMs,
  artists: Array.isArray(it.meta?.artists) ? it.meta.artists : [],
  coverUri: it.meta?.coverUri || undefined,
  albums: Array.isArray(it.meta?.albums) ? it.meta.albums : [],
  studio: { src: it.srcId, from: it.startMs, to: it.endMs },
});
const likesRedraw = () => { if (typeof likesStudioChanged === "function") likesStudioChanged(); };
// список изменился: синхронизация через архив (libsync.js) отправит это чуть позже одной пачкой, вкладка «Лайки» →
// «Скачанные» перерисуется, плагины с «library» узнают (app/plugins.js слушает whisper:owntracks)
const changed = () => document.dispatchEvent(new CustomEvent("whisper:owntracks"));
const synced = () => { window.libsyncPoke?.(); window.savedChanged?.(); changed(); };

// своя обложка (studio.rs: <номер>.jpg) — адрес для <img>: ymlocal://…/cover/<номер>; нет — "" (list.js cover, yandex.js,
// cast.js). ?v= — когда сделана: новая обложка не берётся из кэша браузера
const LOCAL = (() => { try { return window.__TAURI__.core.convertFileSrc("", "ymlocal").replace(/\/?$/, "/"); } catch { return "ymlocal://localhost/"; } })();
window.studioCover = (id) => {
  if (window.__WEB__) return "";
  const it = byId(String(id ?? ""));
  return it?.cover ? `${LOCAL}cover/${it.id}?v=${it.cover}` : "";
};
window.studioLiked = (id) => !!byId(id)?.liked;
// свой трек как трек плеера — для плейлистов со своими треками (pages/playlists.js); нет такого — null
window.studioRaw = (id) => { const it = byId(String(id)); return it ? toRaw(it) : null; };
// лайкнутые свои треки для «Лайков» (likes.js → withStudioLikes): трек и время лайка, мс (у старых — время сохранения).
// Замена трека (origin «replace») — не отдельный трек: в «Лайках» её нет, лайк ставится самому треку Яндекса
window.studioLikedList = () => items.filter((x) => x.liked && x.origin !== "replace").map((x) => ({ raw: toRaw(x), at: (x.likedAt || x.created || 0) * 1000 }));
window.studioToggleLike = async (t) => {
  const it = byId(String(t?.id));
  if (!it) return;
  const want = !it.liked;
  it.liked = want; it.likedAt = want ? Math.floor(Date.now() / 1000) : 0;
  changed(); refreshHearts();
  try { Object.assign(it, await invoke("studio_update", { id: it.id, liked: want })); synced(); }
  catch (e) { it.liked = !want; toast("Не удалось изменить лайк: " + err(e), 5000); }
  changed(); refreshHearts(); likesRedraw();
};
// свой ли это трек (player/core.js → play: свой играет с диска; чужой — из комнаты или архива). Пока список
// не загружен — null: «не знаю», и плеер пробует диск
window.studioHas = (id) => (loaded ? !!byId(String(id)) : null);
async function loadItems() {
  try { items = await invoke("studio_list"); } catch { items = []; }
  loaded = true;
  changed(); refreshHearts();
  window.plLocalRefresh?.();          // pages/playlists.js: свои треки в открытом плейлисте
  window.savedChanged?.();            // pages/likes.js: вкладка «Скачанные»
  if (items.some((x) => x.liked)) likesRedraw();
  setTimeout(fillCovers, 8000);       // обложки треков с YouTube — потихоньку, после запуска
}
// libsync.js: из архива пришли треки или лайки с другого устройства — перечитать список с диска
window.studioReload = async () => {
  const had = items.some((x) => x.liked);
  await loadItems();
  if (had && !items.some((x) => x.liked)) likesRedraw();
};
// своя замена трека Яндекса (перетащенный файл, связанный с треком): номер её файла или "" (player/core.js → play)
window.studioReplacement = (trackId) => {
  const src = String(trackId ?? "").split(":")[0];
  return (src && items.find((x) => x.origin === "replace" && x.srcId === src)?.id) || "";
};
// новый свой трек (dropin.js — перетащили файл; app/plugins.js — плагин сохранил обрезку)
function addItem(it) {
  if (!it?.id || byId(it.id)) return;
  // у трека одна замена — прошлую Rust уже удалил (drop_audio_local)
  if (it.origin === "replace") items = items.filter((x) => !(x.origin === "replace" && x.srcId === it.srcId));
  items.unshift(it);
  refreshHearts(); likesRedraw(); synced();
  if (COVER_SITES.includes(it.source?.site)) setTimeout(fillCovers, 1500);
}
window.studioAdd = addItem;
window.studioPlay = (id) => playItem(String(id));
// «Лайки» → «Скачанные» (pages/likes.js): все свои треки на диске — с лайком и без; at — когда сохранён, мс
window.studioAll = () => items.map((x) => ({ raw: toRaw(x), at: (x.created || 0) * 1000, origin: x.origin || "cut", site: x.source?.site || "", ext: x.ext || "" }));
// удалить свой трек с диска (окно подтверждения); true — удалён
window.studioRemove = async (id) => { const it = byId(String(id)); if (!it) return false; await remove(it); return !byId(it.id); };
function playItem(id) {
  const i = items.findIndex((x) => x.id === id);
  if (i < 0) return;
  window.Whisper?.queue.play(items.map(toRaw), i);
}
// ---------- обложки треков по ссылке (YouTube, SoundCloud) ----------
// Трек по ссылке без обложки: Rust качает превью ролика YouTube или обложку SoundCloud (studio_cover_fetch), здесь
// из неё вырезается квадрат (у SoundCloud он уже квадратный)
// (у maxresdefault 16:9 — середина; у hqdefault 4:3 картинка 16:9 с полосами — середина без полос), 600×600 JPEG →
// studio_cover_save. У роликов «Исполнитель – Topic» и большинства музыкальных загрузок по центру и так обложка альбома.
// По одному треку, без спешки; превью нет — не спрашиваем неделю (ym_cover_miss); YouTube не отвечает — до следующего раза.
const MISS = "ym_cover_miss", WEEK = 7 * 86400e3, COVER_SITES = ["youtube", "soundcloud"];
let filling = false;
async function squareJpeg(ab) {
  const bmp = await createImageBitmap(new Blob([ab]));
  const w = bmp.width, h = bmp.height;
  let s, sx, sy;
  if (Math.abs(w / h - 1) < 0.1) { s = Math.min(w, h); sx = Math.round((w - s) / 2); sy = Math.round((h - s) / 2); }   // уже квадрат (SoundCloud)
  else if (w / h < 1.5) { s = Math.round((w * 9) / 16); sx = Math.round((w - s) / 2); sy = Math.round((h - s) / 2); }  // 4:3 с полосами
  else { s = h; sx = Math.round((w - s) / 2); sy = 0; }                                                            // 16:9
  const n = Math.min(600, s), c = document.createElement("canvas");
  c.width = c.height = n;
  c.getContext("2d").drawImage(bmp, sx, sy, s, s, 0, 0, n, n);
  bmp.close?.();
  const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.88));
  if (!blob) throw new Error("не удалось сжать обложку");
  return new Uint8Array(await blob.arrayBuffer());
}
async function fillCovers() {
  if (filling || window.__WEB__ || !loaded) return;
  filling = true;
  const miss = lsJSON(MISS, {}, (v) => v && typeof v === "object");
  let made = 0;
  try {
    for (const it of items.slice()) {
      if (it.cover || !COVER_SITES.includes(it.source?.site) || Date.now() - (miss[it.id] || 0) < WEEK || !byId(it.id)) continue;
      try {
        const data = await squareJpeg(await invoke("studio_cover_fetch", { id: it.id }));
        Object.assign(it, await invoke("studio_cover_save", { id: it.id, data: Array.from(data) }));
        made++;
        delete miss[it.id];
        if (made % 10 === 0) coversChanged();
      } catch (e) {
        if (/не отвечает/.test(err(e))) break;          // нет сети — остальные в следующий раз
        miss[it.id] = Date.now();
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  } finally {
    try { localStorage.setItem(MISS, JSON.stringify(miss)); } catch {}
    filling = false;
    if (made % 10) coversChanged();
  }
}
// обложки появились — перерисовать то, где видны свои треки (строки и плеер берут адрес у window.studioCover)
function coversChanged() {
  changed(); likesRedraw(); window.savedChanged?.(); window.plLocalRefresh?.();
}

// для плагинов (app/plugins.js): список без лишнего — что видно человеку
const allItems = () => items.slice();

async function rename(it) {
  const r = await modal({ title: "Название версии", input: { value: it.title, placeholder: "Название", max: 200 }, ok: "Сохранить" });
  if (!r) return;
  try {
    Object.assign(it, await invoke("studio_update", { id: it.id, title: r.value }));
    for (const q of window.queue || []) if (String(q?.id) === it.id) q.title = it.title;     // в плеере — со следующего включения
    synced();
  } catch (e) { toast("Не удалось переименовать: " + err(e), 5000); }
}
async function remove(it) {
  const text = window.libsyncActive?.()
    ? `«${it.title}» удалится с диска и с других устройств (синхронизация через архив). Копия в альбоме архива (если есть) останется.`
    : `«${it.title}» удалится с диска. Копия в архиве (если есть) останется.`;
  const r = await modal({ title: "Удалить версию?", text, ok: "Удалить", danger: true });
  if (!r) return;
  const cur = String(window.queue?.[window.current]?.id ?? "").split(":")[0];
  if (cur === it.id || (it.origin === "replace" && cur === it.srcId)) { toast("Эта версия сейчас играет — включи другой трек и удали её"); return; }
  try {
    await invoke("studio_delete", { id: it.id });
    items = items.filter((x) => x.id !== it.id);
    const sh = sharedAll(); if (sh[it.id]) { delete sh[it.id]; saveShared(sh); }
    refreshHearts(); likesRedraw(); synced();
  } catch (e) { toast("Не удалось удалить: " + err(e), 5000); }
}
async function exportFile(it) {
  try { const p = await invoke("studio_export", { id: it.id }); if (p) toast("Сохранено: " + p, 4000, { kind: "ok" }); }
  catch (e) { toast("Не удалось сохранить файл: " + err(e), 5000); }
}
// подпись «что это за трек» для списков (плагины, «Скачанные»)
const ownWhat = (it) => it.source?.site === "plugin" ? `из плагина · ${String(it.ext || "mp3").toUpperCase()}`
  : it.origin === "replace" ? `замена · ${String(it.ext || "mp3").toUpperCase()}`
  : it.origin === "import" ? `свой файл · ${String(it.ext || "mp3").toUpperCase()}`
  : `${fmt(it.startMs / 1000)}–${fmt(it.endMs / 1000)}`;

// ---------- меню «⋯» ----------
window.Whisper?.ui.trackMenu.add({
  id: "owntracks",
  build(t, m) {
    const raw = t?.raw || t, id = String(raw?.id || "");
    if (isStudio(id)) {
      const it = byId(id);
      if (!it) return false;
      m.item(ICO.share, sharing.has(id) ? "Подготовка ссылки…" : "Поделиться через архив", () => share(it));
      m.item(ICO.edit, "Переименовать…", () => rename(it));
      m.item(ICO.file, "Сохранить файл…", () => exportFile(it));
      m.item(ICO.del, "Удалить версию", () => remove(it), { danger: true });
      return true;
    }
    // у трека Яндекса есть своя замена (перетащенный файл) — её можно убрать, трек снова зазвучит как на Яндексе
    const rep = window.studioReplacement(id), repIt = rep && byId(rep);
    if (repIt) m.item(ICO.del, "Убрать свою замену", () => remove(repIt));
    return !!repIt;
  },
});

shareSetup({ toRaw, stopPreview: () => window.plugStopAudio?.() });     // ownshare.js: трек → трек плеера; плагины замолкают
loadItems();

export { allItems, addItem, toRaw, ownWhat, playItem };
