// Плагины: дополнения из файла .wplug или из «Библиотеки плагинов» (репозиторий Whisper-Music/whisper-plugins).
// Плагин — страничка в песочнице: iframe sandbox="allow-scripts" (без allow-same-origin: «пустое» происхождение —
// ни localStorage, ни IndexedDB, ни доступа к окну приложения), файлы отдаёт протокол wplug (plugins.rs) со своей CSP:
// никакой сети, никаких окон и форм. Команды приложения странице не вызвать: fetch к IPC запрещён CSP, а сообщения
// WebView из кадров до приложения не доходят (мост Tauri WebView кладёт и в кадры — guard.js прячет что может;
// проверка — plugSelftest, smoke «плагины: песочница»). Всё, что плагин может, —
// сообщения сюда (набросок /_sdk/plugin.js → window.Whisper), и только то, что разрешено в plugin.json и одобрено при
// установке (PERMS). Здесь: страницы плагинов (#plugPage, кнопки в боковой панели), пункты в меню трека, мост
// к плееру и своим трекам (library/owntracks.js), карточка «Плагины» (Настройки → Приложение), установка и библиотека.
// Во вкладке браузерной версии плагины не работают: протокол wplug есть только у окна приложения.
import { $, invoke } from "./base.js";
import { modal, showToast } from "./menu.js";
import { goTop, renderTabs, resetView, setActive, setHead } from "./nav.js";
import { isZip, zipNames, zipRead } from "./unzip.js";
import { isStudio } from "../player/like.js";
import { addItem, allItems, ownWhat, playItem, toRaw } from "../library/owntracks.js";
import { ensureVizAudio } from "../player/core.js";
import { pluginApi } from "./plugapi.js";
import { pluginUi } from "./plugui.js";
import { pluginAuto } from "./plugauto.js";
import { pluginWave } from "./plugwave.js";
import { pluginRadio } from "./plugradio.js";

const W = window.Whisper;
const WEB = !!window.__WEB__;
const page = $("#plugPage"), card = $("#plugCard");
// подписи разрешений — то же, что в plugins.rs (PERMISSIONS) и docs/PLUGINS.md репозитория плагинов
const PERMS = {
  page: "Своя страница",
  settings: "Карточка в настройках",
  widget: "Виджет на рабочем столе",
  trackMenu: "Пункты в меню трека",
  player: "Плеер: что играет и управление",
  likes: "Лайки текущего трека",
  queue: "Очередь: добавлять и переставлять треки",
  catalog: "Каталог и рекомендации Яндекса",
  playlists: "Свои плейлисты в Яндекс Музыке",
  ui: "Кнопки и оформление интерфейса",
  automation: "Автоматизация: свои программы из списка, свернуть окно",
  wave: "Свои станции в «Жанрах и настроениях»",
  audio: "Звук треков",
  library: "Свои треки",
  cast: "Вывод на телевизор",
};
// подписи — через i18n.t: список собирается в одну строку, по словарю её целиком не перевести
const tr = (x) => window.i18n?.t?.(x) ?? x;
// подпись разрешения: «net:https://сайт» — доступ к этому сайту (каждый адрес — отдельное разрешение)
// «radio:http(s)://станция[:порт]» — интернет-радио с этого адреса (plugradio.js)
const label = (k) => (k.startsWith("net:") ? tr("Сеть: {}").replace("{}", k.slice(12))
  : k.startsWith("radio:") ? tr("Радио: {}").replace("{}", k.slice(6).replace(/^https?:\/\//, "")) : tr(PERMS[k] || k));
const permList = (ps) => "Разрешения: " + ps.map((k) => label(k).replace(/^./, (c) => c.toLowerCase())).join(", ");
// всё, что плагин просит: разрешения и сайты
const asked = (m) => [...(m.permissions || []), ...(m.network || []).map((o) => "net:" + o), ...(m.radio || []).map((o) => "radio:" + o)];
const PUZZLE = '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M10 4a2 2 0 0 1 4 0v1h4v4h1a2 2 0 0 1 0 4h-1v5H13v-1a2 2 0 0 0-4 0v1H5v-5h1a2 2 0 0 0 0-4H5V5h5z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
const BASE = (() => { try { return window.__TAURI__.core.convertFileSrc("", "wplug").replace(/\/?$/, "/"); } catch { return "wplug://localhost/"; } })();
const MAX_ZIP = 40 * 1048576, MAX_FILES = 200, MAX_TOTAL = 30 * 1048576, STORE_MAX = 256 * 1024;
const err = (e) => String(e?.message || e || "ошибка");
const str = (v, n) => (typeof v === "string" ? v : v == null ? "" : String(v)).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

let list = [];                      // установленные (plugin_list)
// вид плагина — его iframe: страница (ключ id; без страницы и карточки — скрытый, чтобы код плагина работал) и/или
// карточка в настройках (ключ id#settings). У каждого вида свой канал сообщений; плагин — общий (p)
const frames = new Map();           // ключ → { p, kind: "page" | "settings" | "widget", iframe, btn, card, ready, menu: [], busy }
let active = null;                  // id плагина, чья страница открыта

// ---------- что плагину видно ----------
// трек — только описание (без ссылок на файлы, без внутренних полей плеера)
// состояние плеера для плагина: только то, что видно на экране, без внутренностей приложения
function playerState() {
  const s = W?.player.state() || {};
  return {
    playing: !!s.playing, track: pubTrack(window.queue?.[window.current]), position: +s.position || 0, duration: +s.duration || 0,
    volume: +s.volume || 0, rate: +s.rate || 1, liked: !!s.liked, disliked: !!s.disliked,
    modes: { available: !!s.modes?.available, shuffle: !!s.modes?.shuffle, repeat: s.modes?.repeat || 0 },
    from: str(W?.queue?.label?.() || "", 200),
  };
}
function likeSet(key, fn, on) {
  const s = W.player.state();
  if (!s.track) throw new Error("ничего не играет");
  const want = on === undefined || on === null ? !s[key] : !!on;
  if (want !== !!s[key]) W.player[fn]();
  return want;
}

function pubTrack(raw) {
  if (!raw?.id) return null;
  const own = isStudio(raw.id);
  return {
    id: String(raw.id), title: str(raw.title, 200), durationMs: +raw.durationMs || 0,
    artists: (Array.isArray(raw.artists) ? raw.artists : []).slice(0, 6).filter((a) => a?.name).map((a) => ({ id: a.id != null ? String(a.id) : undefined, name: str(a.name, 120) })),
    albums: raw.albums?.[0] ? [{ id: raw.albums[0].id != null ? String(raw.albums[0].id) : undefined, title: str(raw.albums[0].title, 200), year: +raw.albums[0].year || undefined, genre: str(raw.albums[0].genre, 40) || undefined }] : [],
    coverUri: typeof raw.coverUri === "string" ? str(raw.coverUri, 300) : "",
    // своя обложка своего трека (owntracks.js — превью ролика YouTube): адрес картинки с диска, только для <img>
    coverUrl: own ? window.studioCover?.(raw.id) || "" : "",
    own: own ? { src: str(raw.studio?.src, 40), from: +raw.studio?.from || 0, to: +raw.studio?.to || 0 } : null,
  };
}
const pubItem = (it) => ({ id: it.id, title: it.title, liked: !!it.liked, origin: it.origin || "cut", created: (it.created || 0) * 1000, what: ownWhat(it), track: pubTrack(toRaw(it)) });
const yandexId = (id) => /^\d{1,15}(:\d{1,15})?$/.test(String(id));
// описание исходника для сохранённой версии — из трека, который плагин получил от приложения
const metaOf = (t) => ({
  srcTitle: str(t?.title, 200),
  artists: (Array.isArray(t?.artists) ? t.artists : []).slice(0, 6).filter((a) => a?.name).map((a) => ({ id: a.id != null ? str(a.id, 30) : undefined, name: str(a.name, 120) })),
  coverUri: t?.coverUri ? str(t.coverUri, 300) : undefined,
  albums: t?.albums?.[0] ? [{ id: t.albums[0].id != null ? str(t.albums[0].id, 30) : undefined, title: str(t.albums[0].title, 200) }] : [],
});
// стиль приложения для страницы плагина: цвета, шрифты, углы и фон карточек — как у карточек настроек, — свечение,
// какой стиль и тёмный ли он. Только значения CSS (без правил и картинок стиля)
function themeOf() {
  const cs = getComputedStyle(document.documentElement), vars = {};
  const put = (k, v) => { v = String(v || "").trim(); if (v && v.length < 300 && !/url\(|expression|[;{}<>]/i.test(v)) vars[k] = v; };
  for (const k of ["--accent", "--accent2", "--text", "--muted", "--btn-fill", "--on-accent", "--font-display", "--glow", "--glow-c", "--panel-a"]) put(k, cs.getPropertyValue(k));
  put("--font", getComputedStyle(document.body).fontFamily);
  const card = document.querySelector("#settingsPage > .card");
  if (card) {
    const c = getComputedStyle(card);
    put("--card-bg", c.backgroundColor); put("--card-border", c.borderTopColor); put("--radius", c.borderTopLeftRadius);
  }
  const d = document.documentElement.dataset;
  // тёмный ли стиль — по яркости цвета текста (светлый текст — тёмный фон)
  const rgb = (cs.getPropertyValue("--text").match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
  const dark = rgb.length === 3 ? 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] > 128 : true;
  return { vars, base: d.base || "", style: str(d.style, 60), dark, anim: d.anim || "on", lang: window.i18n?.lang || "ru" };
}

// ---------- сообщения ----------
// виджет живёт в своём окне (plugwin.rs): туда сообщения идут через Rust — только JSON, без передачи буферов
const post = (fr, m, transfer) => {
  if (fr.kind === "widget") { invoke("plugw_down", { id: fr.p.id, m }).catch(() => {}); return; }
  try { fr.iframe.contentWindow?.postMessage(m, "*", transfer || []); } catch {}
};
const send = (fr, ev, data) => post(fr, { ev, data });
// разрешения, которые человек дал (plugins.json → granted; у старых установок — все запрошенные)
const granted = (p) => (Array.isArray(p.granted) ? p.granted : p.permissions);
const can = (p, perm) => granted(p).includes(perm);
const has = (fr, perm) => can(fr.p, perm);
const sendAll = (perm, ev, data) => { for (const fr of frames.values()) if (fr.ready && (!perm || has(fr, perm))) send(fr, ev, data); };
let themeT = 0;
const themeAll = () => { clearTimeout(themeT); themeT = setTimeout(() => sendAll(null, "theme", themeOf()), 120); };

function storeGet(id) { try { const o = JSON.parse(localStorage.getItem("ym_plug_data_" + id) || "{}"); return o && typeof o === "object" ? o : {}; } catch { return {}; } }
const API = {
  toast: [null, (fr, text, o) => { showToast(`${fr.p.name}: ${str(text, 200)}`, Math.min(10000, Math.max(1500, +o?.ms || 3500))); }],
  confirm: [null, async (fr, o) => !!(await modal({ title: `${fr.p.name}: ${str(o?.title, 80) || "подтверди"}`, text: str(o?.text, 600), ok: str(o?.ok, 30) || "Готово", danger: !!o?.danger }))],
  "storage.get": [null, (fr, key) => storeGet(fr.p.id)[str(key, 60)] ?? null],
  "storage.set": [null, (fr, key, value) => {
    const o = storeGet(fr.p.id), k = str(key, 60);
    if (!k) throw new Error("пустой ключ");
    if (value == null) delete o[k]; else o[k] = JSON.parse(JSON.stringify(value));
    const s = JSON.stringify(o);
    if (s.length > STORE_MAX) throw new Error("данных плагина больше 256 КБ");
    localStorage.setItem("ym_plug_data_" + fr.p.id, s);
    // другие страницы того же плагина (карточка в настройках ↔ виджет) узнают, что настройка поменялась
    for (const f of frames.values()) if (f !== fr && f.p.id === fr.p.id && f.ready) send(f, "storage", { key: k });
    return true;
  }],
  "page.open": ["page", (fr) => { openPage(fr.p.id); return true; }],
  "trackMenu.add": ["trackMenu", (fr, o) => {
    const id = str(o?.id, 40), label = str(o?.label, 50), when = ["yandex", "own", "any"].includes(o?.when) ? o.when : "yandex";
    if (!id || !label) throw new Error("у пункта нужны id и label");
    fr.menu = fr.menu.filter((x) => x.id !== id);
    if (fr.menu.length >= 5) throw new Error("не больше 5 пунктов меню");
    fr.menu.push({ id, label, when });
    return true;
  }],
  "player.state": ["player", () => playerState()],
  "player.play": ["player", () => { W?.player.play(); return true; }],
  "player.pause": ["player", () => { W?.player.pause(); return true; }],
  "player.toggle": ["player", () => { W?.player.toggle(); return true; }],
  "player.next": ["player", () => { W?.player.next(); return true; }],
  "player.prev": ["player", () => { W?.player.prev(); return true; }],
  // перемотка, секунды (обрезается длиной трека); громкость 0…1; скорость 0.5…2
  "player.seek": ["player", (fr, sec) => {
    const s = W.player.state(), x = Math.max(0, +sec || 0);
    if (!s.track) throw new Error("ничего не играет");
    W.player.seek(s.duration ? Math.min(x, s.duration) : x);
    return true;
  }],
  "player.volume": ["player", (fr, v) => { W.player.setVolume(Math.max(0, Math.min(1, +v || 0))); return true; }],
  "player.rate": ["player", (fr, r) => { W.player.setRate(Math.max(0.5, Math.min(2, +r || 1))); return true; }],
  // перемешивание и повтор (0 — нет, 1 — весь список, 2 — один трек) — там, где их можно менять (modes.available)
  "player.shuffle": ["player", (fr, on) => { if (!W.player.state().modes.available) throw new Error("здесь режимы не меняются"); W.player.setShuffle(!!on); return true; }],
  "player.repeat": ["player", (fr, n) => { if (!W.player.state().modes.available) throw new Error("здесь режимы не меняются"); W.player.setRepeat([0, 1, 2].includes(n) ? n : 0); return true; }],
  // что заиграет дальше — до 20 треков
  "queue.upcoming": ["player", (fr, max) => (W.queue?.upcoming(Math.max(1, Math.min(20, +max || 10))) || []).map((x) => pubTrack(window.queue?.[x.index])).filter(Boolean)],
  // лайк и «не нравится» ТЕКУЩЕГО трека (меняет аккаунт Яндекса — отдельное разрешение); on не задан — переключить
  "player.like": ["likes", (fr, on) => likeSet("liked", "like", on)],
  "player.dislike": ["likes", (fr, on) => likeSet("disliked", "dislike", on)],
  // уровни звука для своего визуализатора: on — присылать событие "levels" (24 полосы 0…255, ~30 раз в секунду)
  "player.levels": ["player", (fr, on) => { fr.levels = !!on; levelsSync(); return true; }],
  "audio.source": ["audio", async (fr, id) => {
    if (!yandexId(id)) throw new Error("звук — только у треков Яндекс Музыки");
    let ab = await invoke("studio_source", { trackId: String(id) });
    if (!(ab instanceof ArrayBuffer)) ab = new Uint8Array(ab).buffer;
    return { value: ab, transfer: [ab] };
  }],
  "audio.info": ["audio", (fr, id) => { if (!yandexId(id)) throw new Error("только у треков Яндекс Музыки"); return invoke("studio_info", { trackId: String(id) }); }],
  // телевизор (player/cast.js): сам вывод — в приложении, плагин только выбирает устройство
  "cast.state": ["cast", () => window.cast?.state?.() ?? null],
  "cast.scan": ["cast", () => window.cast.scan()],
  "cast.connect": ["cast", (fr, id) => window.cast.pick(str(id, 200))],
  "cast.off": ["cast", () => window.cast.off()],
  "library.list": ["library", () => allItems().map(pubItem)],
  // запрос в интернет — только к сайту, который человек выдал (net:<адрес>); ходит Rust (plugin_fetch), не страница
  // обычный запрос: до 4 МБ туда и 16 МБ обратно (plugins.rs); большая передача — net.transfer, с подтверждением
  "net.fetch": [null, (fr, url, o) => netCall(fr, url, o, false)],
  "net.transfer": [null, (fr, url, o) => netCall(fr, url, o, true)],

  "library.play": ["library", (fr, id) => { if (!isStudio(id)) throw new Error("это не свой трек"); playItem(String(id)); return true; }],
  "library.saveCut": ["library", async (fr, o) => {
    if (!yandexId(o?.trackId)) throw new Error("обрезать можно только трек Яндекс Музыки");
    const title = str(o.title, 200);
    if (!title) throw new Error("нужно название");
    await askSave(fr, title, 0);
    const it = await invoke("studio_save", { trackId: String(o.trackId), startMs: Math.round(+o.startMs || 0), endMs: Math.round(+o.endMs || 0), title, meta: metaOf(o.track) });
    addItem(it);
    return pubItem(it);
  }],
  // готовое аудио своим треком (дорожки «Студии» и т. п.): только с согласия человека и в пределах потолка плагина
  "library.saveAudio": ["library", async (fr, o) => {
    const audio = o?.audio instanceof ArrayBuffer ? new Uint8Array(o.audio) : ArrayBuffer.isView(o?.audio) ? new Uint8Array(o.audio.buffer, o.audio.byteOffset, o.audio.byteLength) : null;
    if (!audio?.length) throw new Error("нет звука");
    if (audio.length > 150 * 1048576) throw new Error("файл больше 150 МБ");
    const title = str(o.title, 200);
    if (!title) throw new Error("нужно название");
    if (o.trackId != null && o.trackId !== "" && !yandexId(o.trackId)) throw new Error("исходник — только трек Яндекс Музыки");
    await askSave(fr, title, audio.length);
    const meta = { trackId: o.trackId ? String(o.trackId) : "", kind: str(o.kind, 24), title, startMs: Math.max(0, Math.round(+o.startMs || 0)),
      endMs: Math.max(0, Math.round(+o.endMs || 0)), durationMs: Math.max(0, Math.round(+o.durationMs || 0)), meta: metaOf(o.track) };
    const it = await window.__TAURI__.core.invoke("studio_save_audio", audio, { headers: { "x-plug-id": encodeURIComponent(fr.p.id), "x-meta": encodeURIComponent(JSON.stringify(meta)) } });
    addItem(it);
    return pubItem(it);
  }],
};
// очередь, каталог Яндекса и свои плейлисты (plugapi.js), кнопки и оформление (plugui.js)
const UI = pluginUi({ str, send, showToast, BASE });
// автоматизация (plugauto.js): запущены ли программы из списка плагина, весь экран, свернуть / вернуть окно
const AUTO = pluginAuto({ frames, has, send });
// свои станции «Моей волны» (plugwave.js): разделы в «Жанрах и настроениях», подборки плагина
const WAVE = pluginWave({ frames, has, send, str });
// интернет-радио по адресам из "radio" в plugin.json (plugradio.js, Rust — radio.rs)
const RADIO = pluginRadio({ frames, granted, send, str });
Object.assign(API, pluginApi({ pubTrack, str }), UI.api, AUTO.api, WAVE.api, RADIO.api);
// ---------- уровни звука для визуализаторов плагинов ----------
// Пока хоть одна страница плагина просит уровни, звук идёт через анализ (core.js → vizWanted смотрит на plugVizOn).
// Такт — из воркера (plugtick.js): спрятанная в трей страница свои таймеры почти останавливает, а виджет на столе виден.
const BANDS = 24, LO = 1, HI = 360;          // полосы — от ~47 Гц до ~17 кГц, по логарифму (как слышит ухо)
let tick = null, quiet = 0;
function levelsSync() {
  const want = [...frames.values()].some((f) => f.levels);
  window.plugVizOn = want;
  if (want && !tick) {
    try { tick = new Worker("app/plugtick.js"); tick.onmessage = levelsTick; tick.postMessage(33); } catch { tick = null; }
    try { ensureVizAudio(); } catch {}
  } else if (!want && tick) { tick.terminate(); tick = null; }
}
function levelsTick() {
  const an = window.analyser, fq = window.freq, playing = !!W?.player.state().playing;
  if (!an || !fq || !playing) {
    if (quiet++ === 0) for (const f of frames.values()) if (f.levels && f.ready) send(f, "levels", new Array(BANDS).fill(0));
    if (playing && !an && quiet % 60 === 1) { try { ensureVizAudio(); } catch {} }
    return;
  }
  quiet = 0;
  an.getByteFrequencyData(fq);
  const out = new Array(BANDS);
  for (let i = 0; i < BANDS; i++) {
    const a = Math.floor(LO * Math.pow(HI / LO, i / BANDS)), b = Math.max(a + 1, Math.floor(LO * Math.pow(HI / LO, (i + 1) / BANDS)));
    let s = 0;
    for (let k = a; k < b && k < fq.length; k++) s += fq[k];
    out[i] = Math.round(s / (b - a));
  }
  for (const f of frames.values()) if (f.levels && f.ready) send(f, "levels", out);
}

// ---------- сеть плагина (net.fetch / net.transfer) ----------
async function netCall(fr, url, o, big) {
  let u;
  try { u = new URL(String(url)); } catch { throw new Error("неверный адрес"); }
  if (u.protocol !== "https:" || !has(fr, "net:" + u.origin)) throw new Error(`плагину не разрешён доступ к ${u.hostname}`);
  const body = typeof o?.body === "string" ? new TextEncoder().encode(o.body)
    : o?.body instanceof ArrayBuffer ? new Uint8Array(o.body) : ArrayBuffer.isView(o?.body) ? new Uint8Array(o.body.buffer, o.body.byteOffset, o.body.byteLength) : new Uint8Array(0);
  if (!big && body.length > 4 * 1048576) throw new Error("запрос больше 4 МБ — для больших файлов есть Whisper.net.transfer");
  if (big) await askTransfer(fr, u, body.length);
  const hdrs = {};
  for (const [k, v] of Object.entries(o?.headers && typeof o.headers === "object" ? o.headers : {}).slice(0, 32)) hdrs[str(k, 64)] = String(v).slice(0, 8192);
  const enc = encodeURIComponent;
  const res = await window.__TAURI__.core.invoke("plugin_fetch", body, { headers: {
    "x-plug-id": enc(fr.p.id), "x-plug-url": enc(u.href), "x-plug-method": enc(str(o?.method, 10) || "GET"), "x-plug-headers": enc(JSON.stringify(hdrs)),
    ...(big ? { "x-plug-large": "1" } : {}),
  } });
  const all = new Uint8Array(res instanceof ArrayBuffer ? res : res.buffer ?? res);
  const n = new DataView(all.buffer, all.byteOffset, 4).getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(all.subarray(4, 4 + n)));
  const out = all.slice(4 + n).buffer;
  return { value: { status: meta.status, headers: meta.headers || {}, body: out }, transfer: [out] };
}
// большая передача (до 200 МБ туда, 300 МБ обратно, 15 минут) — каждый раз с согласия: окно «Отправить … на сайт?».
// «Не спрашивать» — для этого плагина и сайта до перезапуска; три отказа подряд — 10 минут без вопросов (сразу отказ)
const bigTrust = new Set(), bigNo = new Map();
let bigQueue = Promise.resolve();
function askTransfer(fr, u, size) {
  const key = fr.p.id + " " + u.origin;
  const run = async () => {
    if (bigTrust.has(key)) return;
    const no = bigNo.get(key);
    if (no && no.n >= 3 && Date.now() - no.at < 10 * 60e3) throw new Error("передача отклонена");
    const ok = await new Promise((resolve) => {
      let res = false;
      const d = window.openDetails({
        title: `${fr.p.name}: большая передача`, foot: false, onClose: () => resolve(res),
        body: (b) => {
          b.append(el("p", "plugdesc", size ? `Плагин отправит ${mb(size)} МБ на ${u.hostname} и получит ответ (до 300 МБ, до 15 минут).`
            : `Плагин скачает с ${u.hostname} до 300 МБ (до 15 минут).`));
          b.append(el("p", "plugnote", "Отправляется то, что плагину доступно (например, звук трека). Соглашайся, только если доверяешь и плагину, и сайту."));
          const lab = el("label", "plugperm"), cb = el("input"); cb.type = "checkbox";
          lab.append(cb, el("span", "", "Не спрашивать для этого сайта до перезапуска приложения"));
          b.append(lab);
          const row = el("div", "row dtfoot");
          const n = el("button", "nav", "Не отправлять"); n.type = "button"; n.onclick = () => d.close();
          const y = el("button", "nav active", size ? "Отправить" : "Скачать"); y.type = "button";
          y.onclick = () => { res = true; if (cb.checked) bigTrust.add(key); d.close(); };
          row.append(n, y); b.append(row);
          requestAnimationFrame(() => y.focus());
        },
      });
    });
    if (!ok) { const p = bigNo.get(key); bigNo.set(key, { n: (p && Date.now() - p.at < 10 * 60e3 ? p.n : 0) + 1, at: Date.now() }); throw new Error("передача отклонена"); }
    bigNo.delete(key);
  };
  const p = bigQueue.then(run, run);
  bigQueue = p.catch(() => {});
  return p;
}

// ---------- сохранение на компьютер — только с согласия ----------
// Каждый трек, который плагин хочет положить на диск, человек подтверждает (можно «Не спрашивать» — до перезапуска
// приложения). Отказали три раза подряд — плагин 10 минут больше не спрашивает (не засыпает окнами). Окна — по одному.
const saveTrust = new Set(), saveNo = new Map();
let saveQueue = Promise.resolve();
const mb = (n) => (n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0).replace(".", ",");
function askSave(fr, title, size) {
  const id = fr.p.id;
  const run = async () => {
    if (saveTrust.has(id)) return;
    const no = saveNo.get(id);
    if (no && no.n >= 3 && Date.now() - no.at < 10 * 60e3) throw new Error("сохранение отклонено");
    const mine = allItems().filter((x) => x.source?.site === "plugin" && x.source.id === id);
    const used = mine.reduce((s, x) => s + (x.size || 0), 0);
    const ok = await new Promise((resolve) => {
      let res = false;
      const d = window.openDetails({
        title: `${fr.p.name}: сохранить трек?`, foot: false, onClose: () => resolve(res),
        body: (b) => {
          b.append(el("p", "plugdesc", size ? `«${title}» (${mb(size)} МБ) сохранится на этом компьютере своим треком — он появится в «Лайки» → «Скачанные».`
            : `«${title}» сохранится на этом компьютере своим треком — он появится в «Лайки» → «Скачанные».`));
          if (size) b.append(el("p", "plugnote", `Этот плагин уже сохранил ${mine.length} из 50 треков, ${mb(used)} МБ из 2 ГБ.`));
          const lab = el("label", "plugperm"), cb = el("input"); cb.type = "checkbox";
          lab.append(cb, el("span", "", "Не спрашивать до перезапуска приложения"));
          b.append(lab);
          const row = el("div", "row dtfoot");
          const n = el("button", "nav", "Не сохранять"); n.type = "button"; n.onclick = () => d.close();
          const y = el("button", "nav active", "Сохранить"); y.type = "button";
          y.onclick = () => { res = true; if (cb.checked) saveTrust.add(id); d.close(); };
          row.append(n, y); b.append(row);
          requestAnimationFrame(() => y.focus());
        },
      });
    });
    if (!ok) { const p = saveNo.get(id); saveNo.set(id, { n: (p && Date.now() - p.at < 10 * 60e3 ? p.n : 0) + 1, at: Date.now() }); throw new Error("сохранение отклонено"); }
    saveNo.delete(id);
  };
  const p = saveQueue.then(run, run);
  saveQueue = p.catch(() => {});
  return p;
}
// что можно виджету: без окон в главном окне (его может не быть на экране) и без двоичных данных (окно — через JSON)
const WIDGET_API = new Set(["toast", "storage.get", "storage.set", "player.state", "player.play", "player.pause", "player.toggle", "player.next", "player.prev", "player.levels",
  "player.seek", "player.volume", "player.rate", "player.shuffle", "player.repeat", "player.like", "player.dislike", "queue.upcoming",
  "queue.playNext", "queue.add", "queue.remove", "queue.move", "queue.play", "catalog.search", "catalog.tracks", "catalog.album",
  "catalog.artistTracks", "catalog.wave", "catalog.tempo", "playlists.list", "playlists.create", "playlists.tracks", "playlists.set",
  "playlists.add", "playlists.remove", "playlists.rename", "playlists.delete", "ui.button", "ui.remove", "ui.css",
  "auto.state", "app.minimize", "app.restore", "wave.section", "wave.feed", "radio.play", "radio.stop", "radio.state", "radio.stations",
  "cast.state", "cast.scan", "cast.connect", "cast.off", "library.list", "library.play", "audio.info"]);
async function handle(fr, m) {
  const api = API[m.method];
  if (!api) return post(fr, { re: m.id, ok: false, error: "нет такого действия: " + str(m.method, 40) });
  if (fr.kind === "widget" && !WIDGET_API.has(m.method)) return post(fr, { re: m.id, ok: false, error: "в виджете недоступно: " + str(m.method, 40) });
  if (api[0] && !has(fr, api[0])) return post(fr, { re: m.id, ok: false, error: `плагину не разрешено: ${api[0]}` });
  if (fr.busy >= 16) return post(fr, { re: m.id, ok: false, error: "слишком много запросов сразу" });
  fr.busy++;
  try {
    const r = await api[1](fr, ...(Array.isArray(m.args) ? m.args.slice(0, 4) : []));
    if (r && typeof r === "object" && r.transfer) post(fr, { re: m.id, ok: true, value: r.value }, r.transfer);
    else post(fr, { re: m.id, ok: true, value: r ?? null });
  } catch (e) { post(fr, { re: m.id, ok: false, error: err(e) }); }
  fr.busy--;
}
function onMsg(fr, m) {
  if (!m || typeof m !== "object") return;
  if (m.hello) {
    fr.ready = true; send(fr, "permissions", granted(fr.p).slice()); send(fr, "theme", themeOf());
    AUTO.sync();
    if (fr.kind === "widget" || (fr.kind === "page" ? active === fr.p.id : fr.seen)) send(fr, "show");
    return;
  }
  if (typeof m.height === "number") { if (fr.iframe) fr.iframe.style.height = Math.min(20000, Math.max(fr.kind === "page" ? 120 : 24, m.height | 0)) + "px"; return; }
  if (typeof m.method === "string" && Number.isSafeInteger(m.id)) handle(fr, m);
}
window.addEventListener("message", (e) => {
  for (const f of frames.values()) if (f.iframe && f.iframe.contentWindow === e.source) return onMsg(f, e.data);
});

// ---------- виджеты на рабочем столе (plugwin.rs, окно plugwidget.html) ----------
// Показывать ли виджет — выбор человека (кнопка в карточке «Плагины», крестик на виджете). По умолчанию виджет
// включённого плагина с разрешением «widget» показан; убранные — ym_plug_widgets_off { id: 1 }
const wOff = () => { try { const o = JSON.parse(localStorage.getItem("ym_plug_widgets_off") || "{}"); return o && typeof o === "object" ? o : {}; } catch { return {}; } };
const wPrefSet = (id, on) => { const o = wOff(); if (on) delete o[id]; else o[id] = 1; try { localStorage.setItem("ym_plug_widgets_off", JSON.stringify(o)); } catch {} };
const widgetOk = (p) => !!p.widget && p.enabled && can(p, "widget");
async function widgetOpen(p) {
  const key = p.id + "#widget";
  if (WEB || frames.has(key) || !widgetOk(p)) return;
  frames.set(key, { p, kind: "widget", iframe: null, ready: false, menu: [], busy: 0 });
  try { await invoke("plugin_widget", { id: p.id, on: true }); }
  catch (e) { frames.delete(key); showToast(`${p.name}: ${err(e)}`, 5000); }
}
function widgetClose(id) {
  if (!frames.delete(id + "#widget")) return;
  levelsSync();
  invoke("plugin_widget", { id, on: false }).catch(() => {});
}
// сообщения плагина из окна виджета; id плагина подставил Rust по метке окна
window.__TAURI__?.event?.listen("plugw-up", (e) => { const fr = frames.get(String(e.payload?.id) + "#widget"); if (fr) onMsg(fr, e.payload.m); });
// крестик на полоске виджета: окно закрыто — выключатель в карточке снимается
window.__TAURI__?.event?.listen("plugw-closed", (e) => { const id = String(e.payload?.id); frames.delete(id + "#widget"); levelsSync(); wPrefSet(id, false); paintCard(); });
// окно пропало само (перезапустился Проводник — вместе с ним рабочий стол): открыть заново, если виджет всё ещё нужен
window.__TAURI__?.event?.listen("plugw-lost", (e) => {
  const id = String(e.payload?.id);
  if (!frames.delete(id + "#widget")) return;
  levelsSync();
  setTimeout(() => { const p = list.find((x) => x.id === id); if (p && !wOff()[id]) widgetOpen(p); }, 3000);
});

// ---------- плагины в окне ----------
function frame(p, entry, cls) {
  const iframe = el("iframe", cls);
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.title = p.name;
  iframe.src = `${BASE}${p.base}/${entry}?v=${p.installed}`;     // p.base — случайный путь файлов плагина (plugins.rs base_of)
  return iframe;
}
// карточка видна (открыты настройки и её вкладка, она в окне) — плагину "show", ушла — "hide"
const cardSeen = new IntersectionObserver((list) => {
  for (const e of list) {
    const fr = [...frames.values()].find((f) => f.card === e.target);
    if (!fr || fr.seen === e.isIntersecting) continue;
    fr.seen = e.isIntersecting;
    if (fr.ready) send(fr, fr.seen ? "show" : "hide");
  }
});
function start(p) {
  if (!WEB && widgetOk(p) && !wOff()[p.id]) widgetOpen(p);
  if (WEB || !p.enabled || frames.has(p.id) || frames.has(p.id + "#settings")) return;
  const pg = p.page && can(p, "page"), st = p.settings && can(p, "settings");
  // невидимая страница — плагину без страницы, карточки и виджета (например, только пункты меню трека)
  if (pg || (!st && !p.widget)) {
    const iframe = frame(p, p.entry, "plugframe");
    iframe.hidden = true;
    page.append(iframe);
    let btn = null;
    if (pg) {
      btn = el("button", "nav plugnav", p.page.title || p.name);
      btn.id = "plug-" + p.id; btn.type = "button"; btn.title = p.page.title || p.name;     // описание плагина длинное — в подсказке только название
      if (p.page.icon) btn.style.setProperty("--ic", `url("${BASE}${p.base}/${p.page.icon}")`);
      btn.onclick = () => openPage(p.id);
      const side = $(".app > .side"), sp = side?.querySelector(":scope > .spacer");
      if (side) side.insertBefore(btn, sp || null);
    }
    frames.set(p.id, { p, kind: "page", iframe, btn, ready: false, menu: [], busy: 0 });
  }
  // карточка в настройках: как обычная карточка вкладки (tabs.js), внутри — страница плагина без своей рамки
  const set = $("#settingsPage");
  if (st && set) {
    const card = el("div", "card plugcard");
    card.id = "plugset-" + p.id; card.dataset.tab = p.settings.tab || "int";
    card.append(el("h3", "", p.settings.title || p.name));
    const iframe = frame(p, p.settings.entry || p.entry, "plugframe plugcardframe");
    card.append(iframe);
    set.append(card);
    cardSeen.observe(card);
    frames.set(p.id + "#settings", { p, kind: "settings", iframe, card, seen: false, ready: false, menu: [], busy: 0 });
  }
}
function stop(id, update) {
  widgetClose(id);
  UI.drop(id);
  WAVE.drop(id);
  RADIO.drop(id);
  setTimeout(AUTO.sync);
  const views = [id, id + "#settings"].map((k) => frames.get(k)).filter(Boolean);
  if (!views.length) return;
  frames.delete(id); frames.delete(id + "#settings");
  levelsSync();
  // выбирать телевизор больше нечем — звук возвращается в приложение
  if (!update && has(views[0], "cast") && window.cast?.on?.() && ![...frames.values()].some((f) => has(f, "cast"))) window.castOff?.();
  if (active === id) { active = null; $("#likes")?.click(); }
  for (const fr of views) { fr.iframe.remove(); fr.btn?.remove(); if (fr.card) { cardSeen.unobserve(fr.card); fr.card.remove(); } }
}
// открыть плагин: его страницу или, если страницы нет, его карточку в настройках
function openPlugin(p) {
  if (p.page && can(p, "page")) openPage(p.id); else if (p.settings && can(p, "settings")) window.openSetting?.("#plugset-" + p.id);
}
function openPage(id) { const p = frames.get(id)?.p; if (p?.page && can(p, "page")) goTop(() => show(id)); }
function show(id) {
  const fr = frames.get(id);
  if (!fr) return;
  ++window.nav;
  setHead({ title: fr.p.page?.title || fr.p.name }); setActive("plug-" + id); renderTabs(false); resetView();
  $("#list").hidden = true; page.hidden = false;
  for (const f of frames.values()) if (f.kind === "page") f.iframe.hidden = f !== fr;
  active = id;
  if (fr.ready) { send(fr, "theme", themeOf()); send(fr, "show"); }
}
// nav.js → resetView: страница плагина закрылась
window.plugHide = () => {
  if (!active) return;
  const fr = frames.get(active);
  active = null;
  if (fr) { fr.iframe.hidden = true; if (fr.ready) send(fr, "hide"); }
};
// самопроверка песочницы (perf.js → smoke): служебная страница протокола пробует выбраться и сообщает итог.
// Две страницы: как у плагина (с guard.js) и без него — команды приложения не должны дойти ни там, ни там
function selftestPage(name) {
  return new Promise((resolve) => {
    const f = el("iframe");
    f.setAttribute("sandbox", "allow-scripts"); f.hidden = true;
    const done = (r) => { window.removeEventListener("message", on); clearTimeout(t); f.remove(); resolve(r); };
    const on = (e) => { const s = e.source === f.contentWindow && e.data?.selftest; if (s) done(s); };
    const t = setTimeout(() => done({ error: "нет ответа" }), 12000);
    window.addEventListener("message", on);
    // probe — id установленного плагина: страница пробует подгрузить его файл старым прямым путём «/<id>/…» (должно не выйти)
    const probe = list.find((p) => p.enabled)?.id || "studio";
    f.src = BASE + "_sdk/" + name + "?probe=" + encodeURIComponent(probe);
    document.body.append(f);
  });
}
window.plugSelftest = async () => {
  const g = await selftestPage("selftest.html"), raw = await selftestPage("selftest-raw.html");
  const shut = (r) => !r.error && r.invoke !== "open" && r.childInvoke !== "open" && r.fetchIpc === "blocked" && r.fetchNet === "blocked"
    && r.storage === "blocked" && r.parent === "blocked" && r.popup === "blocked" && r.foreign === "blocked";
  // мост Tauri WebView кладёт и в кадры, а часть его свойств guard.js убрать не может (они неудаляемые) — поэтому
  // главное не «есть ли __TAURI_INTERNALS__», а дойдёт ли команда: invoke, fetch к IPC, кадр about:blank внутри
  const ok = shut(g) && shut(raw) && !g.tauri && !g.webview;
  const brief = (r) => r.error || Object.entries(r).filter(([, v]) => v === true || v === "open" || v === "internals").map(([k]) => k).join(",") || "чисто";
  return { ok, guarded: brief(g), raw: brief(raw), g, r: raw };
};
// плеер заиграл / «Поделиться» своей версией — плагины замолкают (свой звук они играют сами, Web Audio)
window.plugStopAudio = () => sendAll(null, "stop");

// ---------- меню трека ----------
W?.ui.trackMenu.add({
  id: "plugins",
  build(t, m) {
    const raw = t?.raw || t;
    if (!raw?.id) return false;
    const own = isStudio(raw.id), ya = yandexId(raw.id);
    let any = false;
    const seen = new Set();          // плагин с двумя видами (страница и карточка) мог добавить пункт дважды
    for (const fr of frames.values()) for (const it of fr.menu) {
      if (it.when === "own" ? !own : it.when === "yandex" ? !ya : !(own || ya)) continue;
      if (seen.has(fr.p.id + "/" + it.id)) continue;
      seen.add(fr.p.id + "/" + it.id);
      m.item(PUZZLE, it.label, () => send(fr, "menu", { item: it.id, track: pubTrack(raw) }));
      any = true;
    }
    return any;
  },
});
W?.on("track", () => sendAll("player", "track", pubTrack(window.queue?.[window.current])));
W?.on("playstate", (s) => { sendAll("player", "playstate", { playing: !!s?.playing }); timeSync(); });
W?.on("seek", () => sendAll("player", "time", timeNow()));
W?.on("volume", (e) => sendAll("player", "volume", { volume: +e?.volume || 0 }));
W?.on("rate", (e) => sendAll("player", "rate", { rate: +e?.rate || 1 }));
W?.on("modes", (m) => sendAll("player", "modes", { available: !!m?.available, shuffle: !!m?.shuffle, repeat: m?.repeat || 0 }));
W?.on("like", (e) => sendAll("player", "like", { liked: !!e?.liked }));
W?.on("dislike", (e) => sendAll("player", "dislike", { disliked: !!e?.disliked }));
// место в треке — раз в секунду, пока играет (между отправками страница плагина может досчитывать сама)
const timeNow = () => { const s = W.player.state(); return { position: +s.position || 0, duration: +s.duration || 0, playing: !!s.playing }; };
let timeT = 0;
function timeSync() {
  const on = !!W?.player.state().playing;
  if (on && !timeT) timeT = setInterval(() => { if (frames.size) sendAll("player", "time", timeNow()); }, 1000);
  else if (!on && timeT) { clearInterval(timeT); timeT = 0; sendAll("player", "time", timeNow()); }
}
document.addEventListener("whisper:owntracks", () => sendAll("library", "library"));
document.addEventListener("whisper:cast", () => sendAll("cast", "cast", window.cast?.state?.() ?? null));
new MutationObserver(themeAll).observe(document.documentElement, { attributes: true, attributeFilter: ["data-style", "data-base", "data-anim", "style", "class"] });
window.i18n?.on?.(themeAll);

// ---------- установка ----------
function b64(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
// .wplug — zip; plugin.json может лежать в папке (берётся она)
async function unpack(bytes) {
  if (bytes.length > MAX_ZIP) throw new Error("файл плагина больше 40 МБ");
  if (!isZip(bytes)) throw new Error("это не плагин (.wplug — zip-архив)");
  const all = zipNames(bytes).filter((z) => !z.name.endsWith("/") && !/(^|\/)(__MACOSX|\.)/.test(z.name));
  const man = all.filter((z) => /(^|\/)plugin\.json$/.test(z.name)).sort((a, b) => a.name.length - b.name.length)[0];
  if (!man) throw new Error("в архиве нет plugin.json");
  const dir = man.name.slice(0, -"plugin.json".length);
  const mine = all.filter((z) => z.name.startsWith(dir));
  if (mine.length > MAX_FILES) throw new Error(`в плагине больше ${MAX_FILES} файлов`);
  if (mine.reduce((s, z) => s + z.size, 0) > MAX_TOTAL) throw new Error("плагин больше 30 МБ");
  const files = [];
  for (const z of mine) {
    const data = await zipRead(bytes, z);
    if (!data) throw new Error(`«${z.name}» сжат неизвестным способом`);
    files.push({ name: z.name.slice(dir.length), data: b64(data) });
  }
  return files;
}
// окно «Установить плагин?»: что он такое и что ему будет можно
// список разрешений с галочками: что из запрошенного плагину дать. Новое при обновлении помечено.
// Ответ — массив выбранных (может быть пустым) или null, если окно закрыли
function permChecks(box, perms, on, prevPerms) {
  const ul = el("div", "plugperms");
  const boxes = [];
  for (const k of perms) {
    const row = el("label", "plugperm");
    const cb = el("input"); cb.type = "checkbox"; cb.checked = on.includes(k); cb.value = k;
    row.append(cb, el("span", "", label(k)));
    if (prevPerms && !prevPerms.includes(k)) row.append(el("em", "plugnew", "новое"));
    boxes.push(cb); ul.append(row);
  }
  if (!perms.length) ul.append(el("p", "plugnote", "нет"));
  // «Выбрать все» — сверху, когда разрешений хотя бы два: включает или снимает все разом; выбрана часть — полоска
  if (boxes.length > 1) {
    const row = el("label", "plugperm plugall");
    const all = el("input"); all.type = "checkbox";
    const sync = () => { const n = boxes.filter((c) => c.checked).length; all.checked = n === boxes.length; all.indeterminate = n > 0 && n < boxes.length; };
    all.onchange = () => { for (const c of boxes) c.checked = all.checked; sync(); };
    for (const c of boxes) c.addEventListener("change", sync);
    row.append(all, el("span", "", "Выбрать все"));
    ul.prepend(row);
    sync();
  }
  box.append(ul);
  return () => boxes.filter((c) => c.checked).map((c) => c.value);
}
// source: "library" — из библиотеки Whisper (код проверен перед публикацией), "file" — неизвестно откуда
function askInstall(m, prev, source) {
  return new Promise((resolve) => {
    let out = null;
    const d = window.openDetails({
      title: prev ? "Обновить плагин?" : "Установить плагин?",
      foot: false,
      onClose: () => resolve(out),
      body: (b) => {
        const head = el("div", "plughead");
        const ver = prev?.version && m.version && prev.version !== m.version ? `v${prev.version} → v${m.version}` : m.version && "v" + m.version;
        head.append(el("b", "", m.name), el("span", "plugmeta", [ver, m.author].filter(Boolean).join(" · ")));
        b.append(head);
        if (m.description) b.append(el("p", "plugdesc", m.description));
        const all = asked(m), net = all.filter((k) => k.startsWith("net:"));
        if (source !== "library") {
          const w = el("div", "plugwarn");
          w.append(el("b", "", "Плагин не из библиотеки Whisper"),
            el("span", "", "Ставь плагины только из источников, которым доверяешь. Плагины из неизвестных мест лучше не запускать."));
          b.append(w);
        }
        b.append(el("p", "plugnote", "Разрешения:"));
        // Обновление: выданное раньше — как было, НОВЫЕ разрешения выключены (пометка «новое»): согласие на них —
        // только своей галочкой, источник (даже библиотека) его не заменяет. Новая установка: сайты и радио выключены,
        // пока их не включишь сам; остальное включено — это окно и есть согласие.
        const before = prev ? asked(prev) : null;
        const on = all.filter((k) => (before ? before.includes(k) && can(prev, k) : !/^(net|radio):/.test(k)));
        const pick = permChecks(b, all, on, before);
        const fresh = before ? all.filter((k) => !before.includes(k)) : [];
        if (fresh.length) b.append(el("p", "plugnote", "Новые разрешения выключены — включи те, что готов дать."));
        if (m.watch?.length && all.includes("automation")) b.append(el("p", "plugnote", "Плагин узнаёт, запущены ли " + m.watch.join(", ") + " и открыто ли что-то на весь экран."));
        if (net.length) b.append(el("p", "plugnote", "С доступом к сайту плагин сможет отправлять туда данные, которые ему доступны (например, звук треков). Включай, только если доверяешь и плагину, и этому сайту."));
        const row = el("div", "row dtfoot");
        const no = el("button", "nav", "Отмена"); no.type = "button"; no.onclick = () => d.close();
        const yes = el("button", "nav active", prev ? "Обновить" : "Установить"); yes.type = "button";
        yes.onclick = () => { out = pick(); d.close(); };
        row.append(no, yes); b.append(row);
        requestAnimationFrame(() => yes.focus());
      },
    });
  });
}
// «Разрешения…» в карточке «Плагины»: снять или вернуть разрешения уже установленному
function editGrants(p) {
  let out = null;
  const d = window.openDetails({
    title: p.name, foot: false,
    onClose: async () => {
      if (!out) return;
      try {
        const np = await invoke("plugin_grant", { id: p.id, granted: out });
        stop(p.id, true);
        await refresh();
        // выбирать телевизор больше нечем — звук возвращается в приложение
        if (!can(np, "cast") && window.cast?.on?.() && ![...frames.values()].some((f) => has(f, "cast"))) window.castOff?.();
      } catch (e) { showToast("Не удалось: " + err(e), 5000); }
    },
    body: (b) => {
      b.append(el("p", "plugnote", "Разрешения:"));
      const pick = permChecks(b, asked(p), granted(p));
      b.append(el("p", "plugnote", "Без разрешения плагин не сможет сделать этого — часть его возможностей может не работать."));
      const row = el("div", "row dtfoot");
      const no = el("button", "nav", "Отмена"); no.type = "button"; no.onclick = () => d.close();
      const yes = el("button", "nav active", "Сохранить"); yes.type = "button";
      yes.onclick = () => { out = pick(); d.close(); };
      row.append(no, yes); b.append(row);
    },
  });
}
async function installBytes(bytes, source) {
  if (WEB) { showToast("Плагины работают только в окне приложения", 5000); return null; }
  try {
    const files = await unpack(bytes);
    const man = await invoke("plugin_check", { files });
    const prev = list.find((p) => p.id === man.id);
    const want = await askInstall(man, prev, source);
    if (!want) return null;
    stop(man.id, true);
    const p = await invoke("plugin_install", { files, source, granted: want });
    await refresh();
    showToast(prev ? `Плагин «${p.name}» обновлён` : `Плагин «${p.name}» установлен`, 4000, { kind: "ok", action: (p.page || p.settings) && p.enabled ? { label: "Открыть", fn: () => openPlugin(p) } : null });
    return p;
  } catch (e) { showToast("Не удалось установить плагин: " + err(e), 7000, { kind: "err" }); return null; }
}
// перетаскивание .wplug в окно (look/bg.js → window.plugDrop)
window.plugDrop = (files) => {
  const all = Array.isArray(files) ? files : [];
  if (all.length !== 1 || !/\.wplug$/i.test(String(all[0].name))) return false;
  (async () => {
    try { await installBytes(new Uint8Array(await invoke("bg_read", { id: all[0].id, kind: "plugin" })), "file"); }
    catch (e) { showToast("Не удалось открыть плагин: " + err(e), 6000, { kind: "err" }); }
  })();
  return true;
};
function pickFile() {
  const inp = el("input"); inp.type = "file"; inp.accept = ".wplug";
  inp.onchange = async () => { const f = inp.files?.[0]; if (f) installBytes(new Uint8Array(await f.arrayBuffer()), "file"); };
  inp.click();
}

// ---------- библиотека ----------
async function libGet(path) { const r = await invoke("pluginlib_fetch", { path }); return r instanceof ArrayBuffer ? new Uint8Array(r) : new Uint8Array(r); }
function openLibrary() {
  const urls = [];
  window.openDetails({
    title: "Библиотека плагинов", wide: true,
    onClose: () => urls.forEach((u) => URL.revokeObjectURL(u)),
    body: async (b) => {
      const st = el("p", "status", "Загрузка…"); b.append(st);
      let idx;
      try { idx = JSON.parse(new TextDecoder().decode(await libGet("index.json"))); }
      catch (e) { st.textContent = "Библиотека недоступна: " + err(e); return; }
      const items = (Array.isArray(idx?.plugins) ? idx.plugins : []).filter((x) => /^[a-z0-9][a-z0-9-]{0,47}$/.test(x?.id || "")).slice(0, 200);
      st.remove();
      if (!items.length) { b.append(el("p", "status", "Пока пусто.")); return; }
      const grid = el("div", "pluglib");
      for (const x of items) {
        const c = el("div", "card pluglibi");
        const pv = el("div", "plugpv"); c.append(pv);
        if (x.preview) libGet(`previews/${x.id}.${/\.(jpg|webp)$/.exec(x.preview)?.[1] || "png"}`).then((u8) => {
          const u = URL.createObjectURL(new Blob([u8])); urls.push(u);
          const im = el("img"); im.alt = ""; im.src = u; pv.append(im);
        }).catch(() => {});
        c.append(el("b", "", str(x.name, 60) || x.id), el("span", "plugmeta", [x.version && "v" + str(x.version, 20), str(x.author, 60)].filter(Boolean).join(" · ")));
        if (x.description) c.append(el("p", "plugdesc", str(x.description, 400)));
        const perms = [...(Array.isArray(x.permissions) ? x.permissions : []).filter((k) => PERMS[k]),
          ...(Array.isArray(x.network) ? x.network : []).filter((o) => /^https:\/\/[a-z0-9.-]+$/.test(o)).map((o) => "net:" + o)];
        if (perms.length) c.append(el("p", "plugnote", permList(perms)));
        const btn = el("button", "nav"); btn.type = "button";
        const paint = () => {
          const have = list.find((p) => p.id === x.id);
          btn.textContent = !have ? "Установить" : have.version !== x.version ? "Обновить" : "Установлен";
          btn.disabled = !!have && have.version === x.version;
          btn.classList.toggle("active", !btn.disabled);
        };
        btn.onclick = async () => {
          btn.disabled = true; btn.textContent = "Загрузка…";
          try { await installBytes(await libGet(`dist/${x.id}.wplug`), "library"); }
          catch (e) { showToast("Не удалось скачать плагин: " + err(e), 6000, { kind: "err" }); }
          paint();
        };
        paint();
        c.append(btn);
        grid.append(c);
      }
      b.append(grid);
    },
  });
}

// ---------- карточка «Плагины» ----------
function paintCard() {
  const box = $("#plugList");
  if (!box) return;
  box.textContent = "";
  $("#plugWeb").hidden = !WEB;
  if (!list.length) { box.append(el("p", "status", "Плагинов пока нет — загляни в библиотеку.")); return; }
  // строка плагина: значок, название и откуда он, выключатель справа; ниже — выданные разрешения чипами и кнопки
  for (const p of list) {
    const row = el("div", "plugrow" + (p.enabled ? "" : " off"));
    const ic = el("span", "plugic");
    if (p.page?.icon && p.enabled && !WEB && p.base) ic.style.setProperty("--ic", `url("${BASE}${p.base}/${p.page.icon}")`);
    const tx = el("div", "plugtx");
    tx.append(el("b", "", p.name), el("span", "plugmeta", [p.version && "v" + p.version, p.author, p.source === "library" ? "из библиотеки" : "из файла"].filter(Boolean).join(" · ")));
    const sw = el("label", "switch"); sw.title = p.enabled ? "Выключить плагин" : "Включить плагин";
    const cb = el("input"); cb.type = "checkbox"; cb.checked = p.enabled; cb.disabled = WEB;
    cb.onchange = async () => {
      try { await invoke("plugin_enable", { id: p.id, on: cb.checked }); p.enabled = cb.checked; if (p.enabled) start(p); else stop(p.id); }
      catch (e) { cb.checked = p.enabled; showToast("Не удалось: " + err(e), 5000); }
      paintCard();
    };
    sw.append(cb, el("i"));
    const body = el("div", "plugbody");
    if (asked(p).length) {
      const chips = el("div", "plugchips"), g = granted(p);
      for (const k of asked(p)) {
        const c = el("span", "plugchip" + (g.includes(k) ? "" : " no") + (/^(net|radio):/.test(k) ? " net" : ""), label(k));
        if (!g.includes(k)) c.title = "Не выдано";
        chips.append(c);
      }
      body.append(chips);
    }
    const acts = el("div", "plugacts");
    const btn = (text, fn, cls = "") => { const x = el("button", "nav plugbtn" + cls, text); x.type = "button"; x.onclick = fn; acts.append(x); return x; };
    if ((p.page || p.settings) && p.enabled && !WEB) btn("Открыть", () => openPlugin(p));
    if (widgetOk(p) && !WEB) {
      const on = frames.has(p.id + "#widget");
      btn(on ? "Убрать виджет" : "Виджет на рабочий стол", async () => {
        wPrefSet(p.id, !on);
        if (on) widgetClose(p.id); else await widgetOpen(p);
        paintCard();
      }, on ? " on" : "").title = on ? "Убрать окно плагина с рабочего стола" : "Показать окно плагина на рабочем столе";
    }
    if (asked(p).length && !WEB) btn("Разрешения…", () => editGrants(p)).title = `Выдано ${granted(p).length} из ${asked(p).length}`;
    btn("Удалить", async () => {
      if (!(await modal({ title: "Удалить плагин?", text: `«${p.name}» и его настройки удалятся. Свои треки, сохранённые через него, останутся.`, ok: "Удалить", danger: true }))) return;
      try { stop(p.id); await invoke("plugin_remove", { id: p.id }); try { localStorage.removeItem("ym_plug_data_" + p.id); } catch {} await refresh(); }
      catch (e) { showToast("Не удалось удалить: " + err(e), 5000); }
    }, " plugdel");
    body.append(acts);
    row.append(ic, tx, sw, body);
    box.append(row);
  }
}
async function refresh() {
  try { list = await invoke("plugin_list"); } catch { list = []; }
  for (const id of new Set([...frames.values()].map((f) => f.p.id))) if (!list.some((p) => p.id === id && p.enabled)) stop(id);
  for (const p of list) start(p);
  paintCard();
}
$("#plugFile")?.addEventListener("click", pickFile);
$("#plugLib")?.addEventListener("click", openLibrary);
if (page && card) refresh();

export { openPage as plugOpen, refresh as plugRefresh };
