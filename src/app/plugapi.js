// Плагины: очередь, каталог Яндекса и свои плейлисты (app/plugins.js подключает эти действия к общему API).
// Всё — через приложение: плагин передаёт только номера треков, данные о треках и запросы к Яндексу делает приложение
// своими именованными операциями (net.rs). Плагин не видит ни лайков, ни чужих плейлистов, ни истории.
// * «queue» — поставить следующим / в конец, убрать, переставить, включить список. Каждое изменение — подсказка
//   «<плагин>: …», чтобы очередь не менялась незаметно.
// * «catalog» — поиск, альбом, треки исполнителя, сведения о треках, волна от трека / исполнителя / жанра / настроения,
//   темп и тональность трека (тот же замер, что у «Переходов», — Rust audio_edges). Не больше 30 запросов в минуту,
//   замеров темпа — 40 за 10 минут; отзывы волне (rotor_feedback) плагину не даются — «Моя волна» от него не учится.
// * «playlists» — плейлисты в Яндекс Музыке, которые СОЗДАЛ ЭТОТ плагин: создать (можно временный — на 1…30 дней, потом
//   приложение удалит его само), прочитать, заменить треки, добавить, убрать, переименовать, удалить. Чужие плейлисты
//   (свои человека, других плагинов) — недоступны. Не больше 10 плейлистов и 500 треков в каждом.
//   Какие плейлисты чьи — localStorage ym_plug_pl { id плагина: [{ kind, title, until }] }.
import { ym } from "./base.js";
import { showToast } from "./menu.js";
import { navigate } from "./nav.js";
import { plCreate, plFetch, showPlaylist } from "../pages/playlists.js";

const W = window.Whisper;
const PL_KEY = "ym_plug_pl", PL_MAX = 10, PL_TRACKS = 500;
const yid = (id) => /^\d{1,15}(:\d{1,15})?$/.test(String(id));
const kindOk = (k) => /^\d{1,12}$/.test(String(k));

export function pluginApi({ pubTrack, str }) {
  // ---------- ограничения частоты ----------
  const hits = new Map();
  function limit(fr, key, n, ms) {
    const k = fr.p.id + "/" + key, now = Date.now();
    const a = (hits.get(k) || []).filter((t) => now - t < ms);
    if (a.length >= n) throw new Error("слишком часто — подожди немного");
    a.push(now); hits.set(k, a);
  }
  const note = (fr, text) => showToast(`${fr.p.name}: ${text}`, 3500);

  // ---------- треки по номерам ----------
  const ids = (v, max) => {
    const a = (Array.isArray(v) ? v : [v]).map((x) => String(x ?? "").trim()).filter(Boolean);
    if (!a.length) throw new Error("нет номеров треков");
    if (a.length > max) throw new Error(`не больше ${max} треков за раз`);
    for (const x of a) if (!yid(x)) throw new Error("номер трека Яндекс Музыки — цифры: " + str(x, 30));
    return a;
  };
  async function tracksOf(list) {
    const out = [];
    for (let i = 0; i < list.length; i += 100) {
      const got = await ym("tracks", { form: { "track-ids": list.slice(i, i + 100).join(",") } });
      const by = new Map((Array.isArray(got) ? got : []).map((t) => [String(t.id), t]));
      for (const id of list.slice(i, i + 100)) { const t = by.get(id.split(":")[0]); if (t) out.push(t); }
    }
    if (!out.length) throw new Error("таких треков нет или они недоступны");
    return out;
  }
  const titles = (ts) => (ts.length === 1 ? `«${ts[0].title}»` : `${ts.length} ${ts.length < 5 ? "трека" : "треков"}`);

  // ---------- свои плейлисты плагина ----------
  const reg = () => { try { const o = JSON.parse(localStorage.getItem(PL_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch { return {}; } };
  const regSave = (o) => { try { localStorage.setItem(PL_KEY, JSON.stringify(o)); } catch {} };
  const mine = (fr) => (Array.isArray(reg()[fr.p.id]) ? reg()[fr.p.id] : []);
  function own(fr, kind) {
    kind = String(kind ?? "");
    const e = mine(fr).find((x) => x.kind === kind);
    if (!kindOk(kind) || !e) throw new Error("этот плейлист создан не этим плагином");
    return e;
  }
  let tail = "/change";
  async function changeRaw(kind, revision, ops) {
    try { return await ym(tail === "/change" ? "playlist_change" : "playlist_change_rel", { id: kind, form: { kind, revision, diff: JSON.stringify(ops) } }); }
    catch (e) { if (tail === "/change" && /^HTTP 404/.test(e.message)) { tail = "/change-relative"; return changeRaw(kind, revision, ops); } throw e; }
  }
  // правка плейлиста по свежей версии; Яндекс отказал из-за устаревшей ревизии — ещё раз
  async function plApply(kind, build) {
    for (let a = 0; ; a++) {
      const p = await plFetch(kind), ops = build(p);
      if (!ops.length) return p;
      try { await changeRaw(kind, p.revision ?? 0, ops); }
      catch (e) { if (a === 0 && /^HTTP 4(00|09|12)/.test(e.message)) continue; throw e; }
      return plFetch(kind);
    }
  }
  const refOf = (t) => {
    const albumId = t.albums?.[0]?.id;
    if (!albumId) throw new Error(`у «${t.title}» нет альбома — Яндекс не даёт добавить такой трек в плейлист`);
    return { id: String(t.id), albumId: String(albumId) };
  };
  const pubPl = (e, p) => ({ kind: e.kind, title: p?.title || e.title, trackCount: p ? p.items.length : undefined, until: e.until || 0 });

  // ---------- каталог ----------
  const pubAlbum = (a) => a && ({ id: String(a.id), title: str(a.title, 200), year: +a.year || undefined, coverUri: str(a.coverUri, 300),
    artists: (a.artists || []).slice(0, 6).map((x) => ({ id: x.id != null ? String(x.id) : undefined, name: str(x.name, 120) })), trackCount: +a.trackCount || undefined });
  const pubArtist = (a) => a && ({ id: String(a.id), name: str(a.name, 120), coverUri: str(a.cover?.uri, 300) });
  const tempo = new Map();          // id → замер | Promise
  let tempoQ = Promise.resolve();   // замеры по одному: каждый — скачать и разобрать трек целиком

  return {
    // ===== очередь =====
    "queue.playNext": ["queue", async (fr, v) => {
      limit(fr, "queue", 20, 60e3);
      const ts = await tracksOf(ids(v, 50));
      for (const t of [...ts].reverse()) W.queue.playNext(t, { quiet: true });
      note(fr, `${titles(ts)} заиграет следующим`);
      return ts.length;
    }],
    "queue.add": ["queue", async (fr, v) => {
      limit(fr, "queue", 20, 60e3);
      const ts = await tracksOf(ids(v, 100));
      for (const t of ts) W.queue.add(t);
      note(fr, `${titles(ts)} — в конце очереди`);
      return ts.length;
    }],
    // убрать / переставить: позиции — как в queue.upcoming() (0 — ближайший)
    "queue.remove": ["queue", (fr, pos) => {
      limit(fr, "queue", 20, 60e3);
      const up = W.queue.upcoming(200), x = up[+pos];
      if (!Number.isInteger(+pos) || !x) throw new Error("в очереди нет такого места");
      W.queue.remove(x.index);
      note(fr, `«${str(x.track?.title, 80)}» убран из очереди`);
      return true;
    }],
    "queue.move": ["queue", (fr, from, to) => {
      limit(fr, "queue", 60, 60e3);
      const n = W.queue.upcoming(200).length;
      if (![from, to].every((v) => Number.isInteger(v) && v >= 0 && v < n)) throw new Error("в очереди нет такого места");
      W.queue.move(from, to);
      return true;
    }],
    // включить свой список вместо очереди (с трека start)
    "queue.play": ["queue", async (fr, v, start) => {
      limit(fr, "queue", 10, 60e3);
      const ts = await tracksOf(ids(v, 200));
      W.queue.play(ts, Math.max(0, Math.min(ts.length - 1, start | 0)));
      note(fr, `включена подборка — ${titles(ts)}`);
      return ts.length;
    }],

    // ===== каталог =====
    "catalog.search": ["catalog", async (fr, text, type = "track", page = 0) => {
      limit(fr, "catalog", 30, 60e3);
      const q = str(text, 200);
      if (!q) throw new Error("пустой запрос");
      if (!["track", "album", "artist"].includes(type)) throw new Error("ищутся track, album или artist");
      const r = await ym("search", { query: { text: q, type, page: Math.max(0, Math.min(20, page | 0)) } });
      const res = r?.[type + "s"]?.results || [];
      return type === "track" ? res.map(pubTrack).filter(Boolean) : type === "album" ? res.map(pubAlbum) : res.map(pubArtist);
    }],
    "catalog.tracks": ["catalog", async (fr, v) => {
      limit(fr, "catalog", 30, 60e3);
      return (await tracksOf(ids(v, 100))).map(pubTrack).filter(Boolean);
    }],
    "catalog.album": ["catalog", async (fr, id) => {
      limit(fr, "catalog", 30, 60e3);
      if (!/^\d{1,15}$/.test(String(id))) throw new Error("номер альбома — цифры");
      const a = await ym("album", { id: String(id) });
      const tracks = (a.volumes || []).flat().map((t) => { if (!t.coverUri) t.coverUri = a.coverUri; if (!t.albums?.length) t.albums = [{ id: a.id, title: a.title }]; return pubTrack(t); });
      return { ...pubAlbum(a), tracks: tracks.filter(Boolean) };
    }],
    "catalog.artistTracks": ["catalog", async (fr, id, page = 0) => {
      limit(fr, "catalog", 30, 60e3);
      if (!/^\d{1,15}$/.test(String(id))) throw new Error("номер исполнителя — цифры");
      const r = await ym("artist_tracks", { id: String(id), query: { page: Math.max(0, Math.min(50, page | 0)), "page-size": 50 } });
      return (r.tracks || []).map(pubTrack).filter(Boolean);
    }],
    // волна от «зерна»: track:<id> (похожие на трек), artist:<id>, album:<id>, genre:rock, mood:calm, activity:…, epoch:…
    "catalog.wave": ["catalog", async (fr, seed) => {
      limit(fr, "catalog", 30, 60e3);
      const s = String(seed ?? "");
      if (!/^(track|artist|album|genre|mood|activity|epoch|user):[\w.:-]{1,60}$/.test(s)) throw new Error("зерно волны — например, track:12345 или genre:rock");
      const r = await ym("rotor_new", { json: { seeds: [s], includeTracksInResponse: true } });
      return (r?.sequence || []).map((x) => pubTrack(x?.track)).filter(Boolean);
    }],
    // темп и тональность: { bpm, bpmSure, key (0…11, 0 — до), minor, keySure, camelot ("8A") } или null
    "catalog.tempo": ["catalog", async (fr, id) => {
      if (!/^\d{1,15}$/.test(String(id))) throw new Error("номер трека — цифры");
      id = String(id);
      if (tempo.has(id)) return await tempo.get(id);
      limit(fr, "tempo", 40, 600e3);
      const job = tempoQ.then(() => window.__TAURI__.core.invoke("audio_edges", { kind: "ym", id })).then((e) => {
        const r = e && e.bpm ? { bpm: Math.round(e.bpm * 10) / 10, bpmSure: !!e.bpm_sure, key: e.key, minor: !!e.minor, keySure: !!e.key_sure, camelot: str(e.camelot, 4) } : null;
        tempo.set(id, r);
        return r;
      }, () => { tempo.delete(id); return null; });
      tempoQ = job.catch(() => {});
      tempo.set(id, job);
      if (tempo.size > 500) tempo.delete(tempo.keys().next().value);
      return await job;
    }],

    // ===== свои плейлисты плагина =====
    "playlists.list": ["playlists", (fr) => mine(fr).map((e) => pubPl(e))],
    // { title, days — временный (1…30 дней), public }
    "playlists.create": ["playlists", async (fr, o = {}) => {
      limit(fr, "playlists", 10, 60e3);
      const title = str(o?.title, 100);
      if (!title) throw new Error("нужно название");
      if (mine(fr).length >= PL_MAX) throw new Error(`у плагина уже ${PL_MAX} плейлистов — удали ненужные`);
      const days = o?.days == null ? 0 : Math.max(1, Math.min(30, o.days | 0));
      const r = await plCreate(title, !!o?.public);
      const e = { kind: String(r.kind), title: r.title || title, until: days ? Date.now() + days * 864e5 : 0 };
      const all = reg(); all[fr.p.id] = [...mine(fr), e]; regSave(all);
      showToast(`${fr.p.name}: создан плейлист «${e.title}»${days ? ` на ${days} дн.` : ""}`, 6000,
        { kind: "ok", action: { label: "Открыть", fn: () => navigate(() => showPlaylist(e.kind)) } });
      return pubPl(e, { title: e.title, items: [] });
    }],
    "playlists.tracks": ["playlists", async (fr, kind) => {
      limit(fr, "playlists", 30, 60e3);
      own(fr, kind);
      return (await plFetch(String(kind))).list.map(pubTrack).filter(Boolean);
    }],
    // заменить треки целиком (подборка дня), добавить, убрать (позиции)
    "playlists.set": ["playlists", async (fr, kind, v) => {
      limit(fr, "playlists", 10, 60e3);
      own(fr, kind);
      const refs = (await tracksOf(ids(v, PL_TRACKS))).map(refOf);
      const p = await plApply(String(kind), (p) => [...(p.items.length ? [{ op: "delete", from: 0, to: p.items.length }] : []), { op: "insert", at: 0, tracks: refs }]);
      return pubPl(own(fr, kind), p);
    }],
    "playlists.add": ["playlists", async (fr, kind, v, at) => {
      limit(fr, "playlists", 20, 60e3);
      own(fr, kind);
      const refs = (await tracksOf(ids(v, 100))).map(refOf);
      const p = await plApply(String(kind), (p) => {
        if (p.items.length + refs.length > PL_TRACKS) throw new Error(`в плейлисте плагина не больше ${PL_TRACKS} треков`);
        return [{ op: "insert", at: at == null ? p.items.length : Math.max(0, Math.min(p.items.length, at | 0)), tracks: refs }];
      });
      return pubPl(own(fr, kind), p);
    }],
    "playlists.remove": ["playlists", async (fr, kind, positions) => {
      limit(fr, "playlists", 20, 60e3);
      own(fr, kind);
      const ps = [...new Set((Array.isArray(positions) ? positions : [positions]).map((x) => x | 0))].sort((a, b) => b - a);
      const p = await plApply(String(kind), (p) => ps.filter((i) => i >= 0 && i < p.items.length).map((i) => ({ op: "delete", from: i, to: i + 1 })));
      return pubPl(own(fr, kind), p);
    }],
    "playlists.rename": ["playlists", async (fr, kind, title) => {
      limit(fr, "playlists", 10, 60e3);
      const e = own(fr, kind), t = str(title, 100);
      if (!t) throw new Error("нужно название");
      await ym("playlist_rename", { id: e.kind, form: { value: t } });
      const all = reg(); all[fr.p.id] = mine(fr).map((x) => (x.kind === e.kind ? { ...x, title: t } : x)); regSave(all);
      await plFetch(e.kind).catch(() => {});
      return true;
    }],
    "playlists.delete": ["playlists", async (fr, kind) => {
      limit(fr, "playlists", 10, 60e3);
      const e = own(fr, kind);
      await plDrop(fr.p.id, e);
      note(fr, `удалён плейлист «${e.title}»`);
      return true;
    }],
  };
}

// удалить плейлист плагина из Яндекса и из списков приложения
async function plDrop(pluginId, e) {
  try { await ym("playlist_delete", { id: e.kind }); }
  catch (er) { if (!/^HTTP 404/.test(er.message)) throw er; }      // уже удалён руками — просто забываем
  window.PL?.full?.delete?.(e.kind);
  if (Array.isArray(window.PL?.list)) window.PL.list = window.PL.list.filter((p) => String(p.kind) !== e.kind);
  let all = {};
  try { all = JSON.parse(localStorage.getItem(PL_KEY) || "{}") || {}; } catch {}
  all[pluginId] = (all[pluginId] || []).filter((x) => x.kind !== e.kind);
  try { localStorage.setItem(PL_KEY, JSON.stringify(all)); } catch {}
}
// временные плейлисты плагинов: срок вышел — удаляются (раз в час и через минуту после запуска)
async function plExpire() {
  let all = {};
  try { all = JSON.parse(localStorage.getItem(PL_KEY) || "{}") || {}; } catch { return; }
  for (const [pid, arr] of Object.entries(all)) for (const e of Array.isArray(arr) ? arr : []) {
    if (e?.until && e.until < Date.now() && kindOk(e.kind)) { try { await plDrop(pid, e); } catch {} }
  }
}
if (!window.__WEB__) { setTimeout(plExpire, 60e3); setInterval(plExpire, 3600e3); }
