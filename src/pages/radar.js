// «Радар новинок»: свежие альбомы и синглы. Источник выбирается сам:
//  · «Мои авторы» — исполнители, которых больше всего слушали за 90 дней (статистика прослушиваний, listenstats.js →
//    window.lstatsApi) и лайкнутые авторы; у каждого — последние релизы (artist_albums), за 90 дней и будущие;
//  · «Популярное» — новинки Яндекса (net.rs new_releases → albums). Статистика выключена — открывается эта вкладка.
// При запуске (через 25 с) и раз в 6 часов — проверка авторов: новое за неделю — одно уведомление (notify.js, вид
// «release»; уведомления выключены — подсказка в окне) и точка на кнопке #radarBtn, пока страницу не открыли.
// Результат — в localStorage ym_radar (на 3 часа), увиденное и показанное в уведомлении — ym_radar_seen { uid, seen, told }.
// ES-модуль, подключён после pages/listenstats.js; его никто не импортирует.
import { $, invoke, mkImg, ym } from "../app/base.js";
import { albumTime, cover } from "../app/list.js";
import { showToast } from "../app/menu.js";
import { goTop, navigate, renderTabs, resetView, setActive, setChips, setHead } from "../app/nav.js";
import { showAlbum, showArtist } from "./artist.js";
import { fmtInt, plRu } from "./stats.js";
import { play } from "../player/core.js";
import { mosaic, mosaicOn } from "../app/mosaic.js";

const CACHE = "ym_radar", SEEN = "ym_radar_seen", VIEW = "ym_radar_view";
const TTL = 3 * 3600e3, DAY = 864e5;
const WINDOW_DAYS = 90, NOTIFY_DAYS = 7, DOT_DAYS = 30;
const MAX_TOP = 20, MAX_LIKED = 10, MIN_MS = 5 * 60e3;       // «основные» авторы: от 5 минут за 90 дней
const SKIP_TYPES = new Set(["podcast", "audiobook", "fairy-tale"]);

const ls = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const statsOn = () => !!window.lstatsApi?.on?.();
const myUid = () => String(window.uid || "");

// ---------- данные ----------
// альбом — только нужные поля (кэш в localStorage)
const lite = (a, by) => ({
  id: a.id, title: String(a.title || ""), coverUri: a.coverUri || "", releaseDate: a.releaseDate || "", year: a.year || 0,
  type: a.type || "", trackCount: a.trackCount || 0, artists: (a.artists || []).slice(0, 4).map((x) => ({ id: x.id, name: String(x.name || "") })),
  ...(by ? { by } : {}),
});
const relTime = (a) => albumTime(a);
const banned = (a) => (a.artists || []).length > 0 && a.artists.every((x) => window.dislikedArtists?.has(String(x.id)));

// по 4 запроса одновременно — 30 авторов не ложатся на сеть одной пачкой
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch { out[k] = null; } }
  }));
  return out;
}

// авторы: из статистики (больше всего времени за 90 дней) + лайкнутые; null — статистика выключена
async function myArtists() {
  const list = [], seen = new Set();
  let fromStats = 0;
  if (statsOn()) {
    try {
      const r = await window.lstatsApi.data(WINDOW_DAYS);
      const names = new Map((r.topArtists || []).map((x) => [x.k, x.m?.name]));
      const top = Object.entries(r.a || {}).filter(([k, ms]) => k[0] === "i" && ms >= MIN_MS).sort((a, b) => b[1] - a[1]).slice(0, MAX_TOP);
      for (const [k] of top) { const id = k.slice(1); if (!seen.has(id)) { seen.add(id); list.push({ id, name: names.get(k) || "" }); fromStats++; } }
    } catch {}
  }
  let liked = 0;
  for (const id of window.likedArtists || []) {
    if (liked >= MAX_LIKED) break;
    if (!seen.has(String(id))) { seen.add(String(id)); list.push({ id: String(id), name: "" }); liked++; }
  }
  return { list, fromStats, liked };
}

async function loadMine() {
  const { list, fromStats, liked } = await myArtists();
  const now = Date.now(), from = now - WINDOW_DAYS * DAY;
  const res = await pool(list, 4, (ar) => ym("artist_albums", { id: ar.id, query: { page: 0, "page-size": 12, "sort-by": "year" } }));
  const byId = new Map();
  res.forEach((r, i) => {
    for (const a of r?.albums || []) {
      if (SKIP_TYPES.has(a.type) || banned(a)) continue;
      const t = relTime(a);
      if (!t || t < from) continue;
      const name = list[i].name || (a.artists || []).find((x) => String(x.id) === list[i].id)?.name || "";
      if (!byId.has(String(a.id))) byId.set(String(a.id), lite(a, name));
    }
  });
  const items = [...byId.values()].sort((a, b) => relTime(b) - relTime(a));
  return { at: now, uid: myUid(), artists: list.length, fromStats, liked, items };
}

async function loadPop() {
  const raw = JSON.parse(await invoke("ym_read", { op: "new_releases", id: null, query: { count: "60" }, form: null, json: null }));
  const ids = (raw?.newReleases || []).map((x) => x?.album?.id).filter((x) => x != null).slice(0, 60);
  if (!ids.length) return { at: Date.now(), uid: myUid(), items: [] };
  const albums = await ym("albums", { form: { "album-ids": ids.join(",") } });
  const items = (albums || []).filter((a) => a && !SKIP_TYPES.has(a.type) && !banned(a)).map((a) => lite(a));
  return { at: Date.now(), uid: myUid(), items };
}

// кэш на 3 часа: { mine, pop }; другой аккаунт — заново
const memo = { mine: null, pop: null };
function cached(kind) {
  if (memo[kind]?.uid === myUid() && Date.now() - memo[kind].at < TTL) return memo[kind];
  const c = ls.get(CACHE, {})?.[kind];
  if (c && c.uid === myUid() && Date.now() - c.at < TTL && Array.isArray(c.items)) return (memo[kind] = c);
  return null;
}
const inflight = {};
function get(kind, force = false) {
  if (!force) { const c = cached(kind); if (c) return Promise.resolve(c); }
  if (inflight[kind]) return inflight[kind];
  inflight[kind] = (kind === "mine" ? loadMine() : loadPop()).then((v) => {
    memo[kind] = v;
    const all = ls.get(CACHE, {}) || {}; all[kind] = v; ls.set(CACHE, all);
    return v;
  }).finally(() => { inflight[kind] = null; });
  return inflight[kind];
}

// ---------- увиденное и уведомления ----------
function seenState() {
  const s = ls.get(SEEN, null);
  return s && s.uid === myUid() ? { uid: s.uid, seen: s.seen || [], told: s.told || [] } : { uid: myUid(), seen: [], told: [], fresh: true };
}
const saveSeen = (s) => ls.set(SEEN, { uid: s.uid, seen: s.seen.slice(-500), told: s.told.slice(-500) });
const within = (a, days) => { const t = relTime(a); return t > Date.now() - days * DAY; };      // будущие — тоже
function paintDot(mine) {
  const b = $("#radarBtn");
  if (!b) return;
  const s = seenState(), seen = new Set(s.seen.map(String));
  const has = !!mine?.items?.some((a) => within(a, DOT_DAYS) && !seen.has(String(a.id)));
  let dot = b.querySelector(".rddot");
  if (has && !dot) { dot = h("i", "rddot"); dot.setAttribute("aria-hidden", "true"); b.append(dot); }
  else if (!has && dot) dot.remove();
  b.title = has ? "Радар новинок — есть новые релизы" : "Радар новинок";      // пустая подсказка стирала подпись свёрнутой панели
}
function markSeen(items) {
  const s = seenState();
  const set = new Set(s.seen.map(String));
  for (const a of items) if (!set.has(String(a.id))) { set.add(String(a.id)); s.seen.push(String(a.id)); }
  saveSeen(s);
}

const typeWord = (a) => (a.type === "single" ? "сингл" : a.type === "compilation" ? "сборник" : "альбом");
const artistsOf = (a) => (a.artists || []).map((x) => x.name).filter(Boolean).join(", ") || a.by || "";

async function check(force = false) {
  if (!myUid() || window.offline) return;
  let mine;
  try { mine = await get("mine", force); } catch { return; }
  paintDot(mine);
  const s = seenState();
  const told = new Set(s.told.map(String));
  // первая проверка: в уведомление — только вышедшее за последние 3 дня, остальное считается уже известным
  const days = s.fresh ? 3 : NOTIFY_DAYS;
  const fresh = mine.items.filter((a) => within(a, days) && !told.has(String(a.id)));
  for (const a of mine.items) if (!told.has(String(a.id))) { told.add(String(a.id)); s.told.push(String(a.id)); }
  saveSeen(s);
  if (!fresh.length) return;
  const a = fresh[0], soon = relTime(a) > Date.now();
  const title = fresh.length === 1 ? artistsOf(a) : "Новинки любимых авторов";
  const body = fresh.length === 1
    ? (soon ? `Скоро выйдет ${typeWord(a)} «${a.title}» — ${dayText(a)}` : `Вышел ${typeWord(a)} «${a.title}»`)
    : `${artistsOf(a)} — «${a.title}» и ещё ${fresh.length - 1}`;
  let shown = false;
  // щелчок по уведомлению: одна новинка — её альбом, несколько — «Радар новинок» (notify-open ниже)
  const act = fresh.length === 1 ? `album:${a.id}` : "radar";
  try { shown = !!(await window.sysNotify?.({ kind: "release", title, body, act })); } catch {}
  // карточка не появилась (браузерная версия, ошибка окна уведомлений) — подсказка в окне; выключил сам — тишина
  const nt = ls.get("ym_notify", {}) || {};
  if (!shown && nt.on !== false && nt.release !== false) showToast(`${title}: ${body}`, 8000, { action: { label: "Открыть", fn: () => goTop(() => showRadar()) } });
}

// ---------- даты ----------
const loc = () => (window.i18n?.lang === "en" ? "en-GB" : "ru-RU");
const midnight = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
function dayText(a) {
  const t = relTime(a), d = new Date(t);
  const o = { day: "numeric", month: "long" };
  if (d.getFullYear() !== new Date().getFullYear()) o.year = "numeric";
  return d.toLocaleDateString(loc(), o);
}
function whenText(a) {
  const t = relTime(a);
  if (!t) return a.year ? String(a.year) : "";
  const diff = Math.round((midnight(Date.now()) - midnight(t)) / DAY);
  if (diff < 0) return `Выйдет ${dayText(a)}`;
  if (diff === 0) return "Сегодня";
  if (diff === 1) return "Вчера";
  if (diff < 7) return `${diff} ${plRu(diff, "день", "дня", "дней")} назад`;
  return dayText(a);
}
const typeLabel = (a) => (a.type === "single" ? "Сингл" : a.type === "compilation" ? "Сборник" : "Альбом");

// ---------- страница ----------
const PLAY = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>';
async function playAlbumId(id) {
  try {
    const a = await ym("album", { id });
    const tracks = (a.volumes || []).flat();
    tracks.forEach((t) => { if (!t.coverUri) t.coverUri = a.coverUri; if (!t.albums?.length) t.albums = [{ id: a.id, title: a.title }]; });
    if (!tracks.length) { showToast("В релизе пока нет треков", 3000); return; }
    wave.on = false; queue = tracks; playCtx = "album"; playAlbum = { id: a.id, title: a.title }; play(0);
  } catch (e) { showToast("Не удалось включить релиз: " + (e?.message || e), 4000, { kind: "err" }); }
}
function artistLinks(box, a) {
  (a.artists || []).forEach((x, i) => {
    if (i) box.append(", ");
    const b = h("button", "rdlink rdart", x.name); b.type = "button"; b.title = x.name;
    if (x.id != null) b.onclick = () => navigate(() => showArtist(x.id)); else b.disabled = true;
    box.append(b);
  });
}
function card(a, isNew) {
  const d = h("div", "rdcard" + (isNew ? " new" : ""));
  const pic = h("button", "rdpic"); pic.type = "button"; pic.title = "Слушать"; pic.setAttribute("aria-label", "Слушать");
  pic.append(mkImg(cover(a, "400x400")));
  pic.insertAdjacentHTML("beforeend", `<span class="rdplay">${PLAY}</span>`);
  if (isNew) pic.append(h("i", "rdbadge", "Новое"));
  pic.onclick = () => playAlbumId(a.id);
  const ttl = h("button", "rdlink rdttl", a.title); ttl.type = "button"; ttl.title = a.title;
  ttl.onclick = () => navigate(() => showAlbum(a.id));
  const sub = h("div", "rdsub"); artistLinks(sub, a);
  const meta = dots(h("span", "rdmeta"), [typeLabel(a), whenText(a)]);
  if (relTime(a) > Date.now()) meta.classList.add("soon");
  d.append(pic, ttl, sub, meta);
  return d;
}
// главная новинка — крупно над сетками
function hero(a, label) {
  const d = h("div", "card rdhero");
  const pic = h("button", "rdpic"); pic.type = "button"; pic.setAttribute("aria-label", "Слушать");
  pic.append(mkImg(cover(a, "400x400")));
  pic.onclick = () => playAlbumId(a.id);
  const tx = h("div", "rdherotx");
  tx.append(h("small", "", label));
  const ttl = h("button", "rdlink rdherottl", a.title); ttl.type = "button"; ttl.title = a.title;
  ttl.onclick = () => navigate(() => showAlbum(a.id));
  const sub = h("div", "rdsub"); artistLinks(sub, a);
  const meta = dots(h("span", "rdmeta"), [typeLabel(a), whenText(a), a.trackCount ? `${fmtInt(a.trackCount)} ${plRu(a.trackCount, "трек", "трека", "треков")}` : ""]);
  const row = h("div", "rdherobtns");
  const pb = h("button", "nav active", "▶ Слушать"); pb.type = "button"; pb.onclick = () => playAlbumId(a.id);
  const ob = h("button", "nav", "Открыть"); ob.type = "button"; ob.onclick = () => navigate(() => showAlbum(a.id));
  row.append(pb, ob);
  tx.append(ttl, sub, meta, row);
  d.append(pic, tx);
  return d;
}
function section(title, items, newSet) {
  const s = h("section", "card rdsec");
  const hd = h("div", "rdsechead"); hd.append(h("h3", "", title), h("span", "rdcount", String(items.length)));
  const grid = h("div", "rdgrid");
  for (const a of items) grid.append(card(a, newSet?.has(String(a.id))));
  s.append(hd, grid);
  return s;
}
// части через « · » — отдельными узлами: так каждую переводит i18n.js
function dots(el, parts) {
  parts.filter(Boolean).forEach((p, i) => { if (i) el.append(" · "); el.append(h("span", "", p)); });
  return el;
}
// вид «Мозаика» (Интерфейс → Расположение): секция — заголовок и плитки, первая плитка крупная
function tileOf(a, isNew) {
  return {
    albumId: a.id, img: cover(a, "200x200"), img2x: cover(a, "400x400"), title: a.title, sub: artistsOf(a), note: [typeLabel(a), whenText(a)],
    badge: isNew ? "Новое" : null, open: () => navigate(() => showAlbum(a.id)), play: () => playAlbumId(a.id),
  };
}
function mosSection(title, items, newSet) {
  const s = h("section", "card rdsec");
  const hd = h("div", "rdsechead"); hd.append(h("h3", "", title), h("span", "rdcount", String(items.length)));
  s.append(hd, mosaic(items.map((a) => tileOf(a, newSet?.has(String(a.id))))));
  return s;
}
function ago(at) {
  const m = Math.round((Date.now() - at) / 60e3);
  return m < 1 ? "только что" : m < 60 ? `${m} мин назад` : `${Math.round(m / 60)} ч назад`;
}

let view = ls.get(VIEW, "") || "";
async function showRadar(force = false) {
  const my = ++nav;
  setHead({ title: "Радар новинок" }); setActive("radarBtn"); renderTabs(false); resetView();
  $("#list").hidden = true; $("#radarPage").hidden = false;
  const body = $("#rdBody"), note = $("#rdNote");
  body.textContent = ""; note.textContent = ""; note.classList.remove("offmsg");
  const on = statsOn();
  // статистика выключена — сначала популярное (выбор вкладки помнится, только пока статистика включена)
  const v = !on ? (view === "mine" ? "mine" : "pop") : view || "mine";
  setChips([["mine", "Мои авторы"], ["pop", "Популярное"]], v, (k) => { view = k; ls.set(VIEW, k); showRadar(); });
  if (window.offline) { note.textContent = "Офлайн-режим — новинки появятся, когда вернётся связь"; note.classList.add("offmsg"); return; }
  if (v === "mine" && !on && !(window.likedArtists?.size)) { body.append(statsOffCard()); return; }
  note.textContent = v === "mine" ? "Новинки авторов загружаются…" : "Новинки загружаются…";
  let data;
  try { data = await get(v, force); }
  catch (e) { if (my === nav) note.textContent = "Не удалось загрузить новинки: " + (e?.message || e); return; }
  if (my !== nav) return;
  note.textContent = "";

  const bar = h("div", "rdbar");
  const src = h("span", "rdsrc");
  if (v === "mine") {
    dots(src, [
      data.fromStats ? `${fmtInt(data.fromStats)} ${plRu(data.fromStats, "автор", "автора", "авторов")} из статистики` : "",
      data.liked ? `${fmtInt(data.liked)} ${plRu(data.liked, "лайкнутый автор", "лайкнутых автора", "лайкнутых авторов")}` : "",
      `обновлено ${ago(data.at)}`,
    ]);
  } else dots(src, ["Новые релизы Яндекс Музыки", `обновлено ${ago(data.at)}`]);
  const rb = h("button", "nav", "↻ Обновить"); rb.type = "button"; rb.onclick = () => showRadar(true);
  bar.append(src, rb);
  body.append(bar);
  if (v === "mine" && !on) body.append(statsOffCard(true));

  const items = data.items || [];
  if (!items.length) {
    note.textContent = v === "mine"
      ? (data.artists ? "За последние три месяца у твоих авторов новинок нет — загляни в «Популярное»" : "Пока не из чего собирать: послушай музыку чуть дольше, и здесь появятся новинки твоих авторов")
      : "Новинок пока нет";
    return;
  }
  const mos = mosaicOn();
  if (v === "pop") {
    if (mos) body.append(mosSection("Популярные новинки", items));
    else body.append(hero(items[0], "Главная новинка"), section("Популярные новинки", items.slice(1)));
    return;
  }
  const s = seenState(), seen = new Set(s.seen.map(String));
  const newSet = new Set(items.filter((a) => within(a, DOT_DAYS) && !seen.has(String(a.id))).map((a) => String(a.id)));
  const now = Date.now(), today = midnight(now);
  const soon = items.filter((a) => relTime(a) > now).sort((a, b) => relTime(a) - relTime(b));
  const out = items.filter((a) => relTime(a) <= now);
  const week = out.filter((a) => relTime(a) >= today - 6 * DAY), month = out.filter((a) => relTime(a) < today - 6 * DAY && relTime(a) >= today - 30 * DAY);
  const older = out.filter((a) => relTime(a) < today - 30 * DAY);
  // мозаика — одно полотно: сначала вышедшее (свежее — крупно в левом верхнем углу), в конце — то, что скоро выйдет
  if (mos) {
    body.append(mosSection("Новинки твоих авторов", [...out, ...soon], newSet));
    markSeen(items);
    paintDot(data);
    return;
  }
  if (out[0]) body.append(hero(out[0], newSet.has(String(out[0].id)) ? "Новинка у твоего автора" : "Последний релиз"));
  const rest = (arr) => arr.filter((a) => a !== out[0]);
  // телефон — одной сеткой, без разбивки по неделям: под главной новинкой вышедшее (свежее — выше), в конце — скорое
  if (window.isMobile) {
    const all = [...rest(out), ...soon];
    if (all.length) body.append(section("Новинки твоих авторов", all, newSet));
    markSeen(items);
    paintDot(data);
    return;
  }
  if (soon.length) body.append(section("Скоро", soon, newSet));
  if (rest(week).length) body.append(section("На этой неделе", rest(week), newSet));
  if (rest(month).length) body.append(section("В этом месяце", rest(month), newSet));
  if (rest(older).length) body.append(section("Раньше", rest(older), newSet));
  markSeen(items);
  paintDot(data);
}
function statsOffCard(small = false) {
  const c = h("div", "card rdoff" + (small ? " small" : ""));
  c.append(h("b", "", "Статистика прослушиваний выключена"),
    h("p", "", small ? "Сейчас здесь только лайкнутые авторы. Со статистикой радар найдёт новинки тех, кого ты слушаешь чаще всего."
      : "Включи её — и здесь появятся новинки авторов, которых ты слушаешь чаще всего. Хранится только на этом устройстве."));
  const b = h("button", "nav active", "Включить статистику"); b.type = "button";
  b.onclick = () => {
    const sw = document.getElementById("lstOn");
    if (sw && !sw.checked) { sw.checked = true; sw.dispatchEvent(new Event("change")); }
    view = "mine"; ls.set(VIEW, "mine"); showRadar(true);
  };
  c.append(b);
  return c;
}

$("#radarBtn").onclick = () => goTop(() => showRadar());
// выключили или включили статистику — источник другой: открытая страница перерисовывается
document.addEventListener("whisper:lstats", () => {
  memo.mine = null;
  const all = ls.get(CACHE, {}) || {}; delete all.mine; ls.set(CACHE, all);
  if (document.querySelector(".main")?.dataset.page === "radarBtn") showRadar();
});
// вид «Список / Мозаика» поменяли — открытый радар перерисовывается (из кэша)
document.addEventListener("whisper:mosaic", () => { if (document.querySelector(".main")?.dataset.page === "radarBtn") showRadar(); });
// первая проверка — когда запуск уже позади, потом раз в 6 часов
setTimeout(() => check(), 25000);
setInterval(() => check(true), 6 * 3600e3);
// уже загруженное (кэш) — точка на кнопке сразу
paintDot(cached("mine"));

// для консоли и проверки (perf.js smoke): что сейчас на радаре
window.radar = { open: () => goTop(() => showRadar()), check, data: (k = "mine", force = false) => get(k, force) };

export { showRadar };

// щелчок по уведомлению о новинке (notifywin.js → notify_ctl → событие notify-open): окно уже показано — открыть, что вышло
window.__TAURI__?.event?.listen("notify-open", (e) => {
  const a = String(e.payload || "");
  const m = a.match(/^album:(\d{1,15})$/);
  if (m) navigate(() => showAlbum(m[1]));
  else if (a === "radar") goTop(() => showRadar());
});
