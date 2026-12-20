// Whisper — набросок для страницы плагина (отдаёт протокол wplug: /_sdk/plugin.js; подключается в index.html плагина
// обычным <script src="/_sdk/plugin.js">). Плагин живёт в песочнице: iframe без своего происхождения, без сети и без
// доступа к окну приложения. Всё, что он может, — через сообщения в приложение (app/plugins.js), и только то, что
// разрешено в plugin.json и одобрено при установке. Здесь — удобная обёртка над этими сообщениями: window.Whisper.
// Описание API — docs/PLUGINS.md в репозитории Whisper-Music/whisper-plugins.
(() => {
  "use strict";
  const pending = new Map(), handlers = Object.create(null);
  let seq = 0;
  const post = (m, transfer) => parent.postMessage(m, "*", transfer || []);

  // цвета, шрифт и углы стиля приложения — переменными на :root (plugin.css берёт оформление из них)
  function applyTheme(t) {
    if (!t || typeof t !== "object") return;
    const r = document.documentElement;
    for (const [k, v] of Object.entries(t.vars || {})) if (/^--[a-z0-9-]{1,40}$/.test(k) && typeof v === "string") r.style.setProperty(k, v);
    if (t.lang) r.lang = t.lang;
    r.dataset.base = t.base || "";
    r.dataset.anim = t.anim === "off" ? "off" : "on";
    W.lang = t.lang === "en" ? "en" : "ru";
    W.style = { id: String(t.style || ""), base: String(t.base || ""), dark: t.dark !== false };
    widgetBg();
  }

  // на рабочем столе под карточкой — обои, а не стекло окна приложения: фон карточки плотнее, по тёмности стиля
  const widgetBg = () => {
    if (W.place !== "widget") return;
    document.documentElement.dataset.place = "widget";
    document.documentElement.style.setProperty("--card-bg", W.style.dark ? "rgba(18,14,28,.9)" : "rgba(250,248,255,.93)");
  };

  addEventListener("message", (e) => {
    if (e.source !== parent) return;
    const m = e.data;
    if (!m || typeof m !== "object") return;
    if (m.re) {
      const p = pending.get(m.re);
      if (!p) return;
      pending.delete(m.re);
      if (m.ok) p.res(m.value); else p.rej(new Error(String(m.error || "ошибка")));
      return;
    }
    if (typeof m.ev === "string") {
      if (m.ev === "theme") applyTheme(m.data);
      if (m.ev === "permissions" && Array.isArray(m.data)) W.permissions = m.data.filter((p) => typeof p === "string");
      for (const fn of handlers[m.ev] || []) { try { fn(m.data); } catch (err) { console.error(err); } }
    }
  });

  const call = (method, ...args) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    post({ id, method, args });
  });

  // высота содержимого → приложению: iframe растягивается под страницу, прокручивается окно приложения
  let lastH = 0;
  // по body, а не по html: высота html не меньше самого кадра — кадр рос бы, но не уменьшался
  const reportHeight = () => {
    const b = document.body;
    if (!b) return;
    const cs = getComputedStyle(b);
    const h = Math.ceil(b.getBoundingClientRect().height + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom));
    if (h > 0 && h !== lastH) { lastH = h; post({ height: h }); }
  };
  const ro = new ResizeObserver(reportHeight);
  if (document.body) ro.observe(document.body); else addEventListener("DOMContentLoaded", () => { ro.observe(document.body); reportHeight(); });

  const netReq = async (m, url, o) => {
    const r = await call(m, String(url), { method: o.method, headers: o.headers, body: o.body });
    const text = () => new TextDecoder().decode(r.body);
    return { ...r, ok: r.status >= 200 && r.status < 300, text, json: () => JSON.parse(text()) };
  };
  const W = {
    lang: "ru",
    /** разрешения, которые человек дал плагину (может быть меньше, чем просит plugin.json) — приходят первыми */
    permissions: [],
    /** где открыта страница: "widget" — окно на рабочем столе (там доступна только часть API), иначе "app" */
    place: /[?&]w=widget(&|$)/.test(location.search) ? "widget" : "app",
    /** стиль приложения: { id, base (neon|royal|steam|lolitta), dark } — после события "theme"; цвета — переменными на :root */
    style: { id: "", base: "", dark: true },
    can: (perm) => W.permissions.includes(perm),
    call,
    /** Событие приложения: "permissions", "show" / "hide" (страница плагина), "theme", "menu" ({ item, track }), "track", "playstate", "library", "cast" */
    on(ev, fn) { (handlers[ev] ||= []).push(fn); return () => { handlers[ev] = handlers[ev].filter((f) => f !== fn); }; },
    toast: (text, opts) => call("toast", String(text), opts || {}),
    confirm: (o) => call("confirm", o || {}),
    storage: { get: (key) => call("storage.get", String(key)), set: (key, value) => call("storage.set", String(key), value) },
    page: { open: () => call("page.open") },
    trackMenu: { add: (item) => call("trackMenu.add", item) },
    /** плеер (разрешение «player»); state() → { playing, track, position, duration, volume, rate, liked, disliked,
     *  modes: { available, shuffle, repeat }, from }; события track, playstate, time (раз в секунду), volume, rate, modes */
    player: { state: () => call("player.state"), play: () => call("player.play"), pause: () => call("player.pause"), toggle: () => call("player.toggle"),
      next: () => call("player.next"), prev: () => call("player.prev"),
      seek: (sec) => call("player.seek", +sec), volume: (v) => call("player.volume", +v), rate: (r) => call("player.rate", +r),
      shuffle: (on) => call("player.shuffle", !!on), repeat: (n) => call("player.repeat", n | 0),
      /** лайк / «не нравится» текущего трека (разрешение «likes»): true / false, без аргумента — переключить */
      like: (on) => call("player.like", on), dislike: (on) => call("player.dislike", on),
      /** уровни звука для своего визуализатора: после levels(true) приходит событие "levels" — 24 числа 0…255 */
      levels: (on = true) => call("player.levels", !!on) },
    /** очередь: upcoming — что дальше (разрешение «player», до 20); остальное — «queue». Треки — номерами Яндекса,
     *  позиции — как в upcoming() (0 — ближайший) */
    queue: { upcoming: (max = 10) => call("queue.upcoming", max),
      playNext: (ids) => call("queue.playNext", ids), add: (ids) => call("queue.add", ids), remove: (pos) => call("queue.remove", pos | 0),
      move: (from, to) => call("queue.move", from | 0, to | 0), play: (ids, start = 0) => call("queue.play", ids, start | 0) },
    /** каталог Яндекса (разрешение «catalog»): поиск, альбом, треки исполнителя, волна от «зерна» (track:<id>, artist:<id>,
     *  genre:rock, mood:…), темп и тональность трека; не больше 30 запросов в минуту */
    catalog: { search: (text, type = "track", page = 0) => call("catalog.search", String(text), type, page | 0),
      tracks: (ids) => call("catalog.tracks", ids), album: (id) => call("catalog.album", String(id)),
      artistTracks: (id, page = 0) => call("catalog.artistTracks", String(id), page | 0), wave: (seed) => call("catalog.wave", String(seed)),
      tempo: (id) => call("catalog.tempo", String(id)) },
    /** свои плейлисты плагина в Яндекс Музыке (разрешение «playlists»): только созданные этим плагином, до 10, до 500 треков */
    playlists: { list: () => call("playlists.list"), create: (o) => call("playlists.create", o), tracks: (kind) => call("playlists.tracks", String(kind)),
      set: (kind, ids) => call("playlists.set", String(kind), ids), add: (kind, ids, at) => call("playlists.add", String(kind), ids, at),
      remove: (kind, positions) => call("playlists.remove", String(kind), positions), rename: (kind, title) => call("playlists.rename", String(kind), String(title)),
      delete: (kind) => call("playlists.delete", String(kind)) },
    /** интерфейс (разрешение «ui»): свои кнопки (head / player / side) — нажатие приходит событием "ui" { button };
     *  своё оформление CSS (как у тем; null — убрать) */
    ui: { button: (o) => call("ui.button", o), remove: (id) => call("ui.remove", String(id)), css: (text) => call("ui.css", text) },
    /** автоматизация (разрешение «automation»): программы из "watch" в plugin.json — state() → { running, foreground,
     *  fullscreen }, изменения — событием "programs"; окно приложения — свернуть / вернуть */
    auto: { state: () => call("auto.state") },
    /** интернет-радио: адреса из "radio" в plugin.json (каждый человек выдаёт отдельно); play(url, { name }) → состояние,
     *  stop(), state() → { on, paused, name, title }; событие "radio" — станция сменилась, пауза, что играет */
    radio: { play: (url, o) => call("radio.play", String(url), o || {}), stop: () => call("radio.stop"), state: () => call("radio.state"),
      /** станции во вкладке «Радио» «Жанров и настроений»: [{ id, label, url }] (до 30; null — убрать) — выбор играет сразу */
      stations: (list) => call("radio.stations", list ?? null) },
    /** свои станции в «Жанрах и настроениях» (разрешение «wave»): section({ title, stations: [{ id, label, seed? }] });
     *  станция без seed — подборка плагина: onStation(fn) — fn(station, recent) → номера треков (до 50), когда нужны ещё */
    wave: {
      section: (o) => call("wave.section", o ?? null),
      onStation: (fn) => W.on("wave", async ({ req, station, recent }) => {
        let ids = [];
        try { ids = (await fn(station, recent || [])) || []; } catch {}
        call("wave.feed", req, ids).catch(() => {});
      }),
    },
    app: { minimize: () => call("app.minimize"), restore: () => call("app.restore") },
    audio: { source: (trackId) => call("audio.source", String(trackId)), info: (trackId) => call("audio.info", String(trackId)) },
    /** saveCut / saveAudio кладут трек на компьютер — приложение каждый раз спрашивает человека (отказ — ошибка) */
    library: { list: () => call("library.list"), saveCut: (o) => call("library.saveCut", o), play: (id) => call("library.play", String(id)),
      saveAudio: (o) => call("library.saveAudio", o) },
    /** Запрос в интернет — только к сайту из "network" в plugin.json, если человек его разрешил. Ходит приложение:
     *  без cookies, без переходов на другие сайты. body — строка, ArrayBuffer или типизированный массив.
     *  Ответ: { status, ok, headers, body: ArrayBuffer, text(), json() }.
     *  fetch — до 4 МБ туда и 16 МБ обратно, 60 с; transfer — большие файлы (до 200 / 300 МБ, 15 минут), каждый раз
     *  с согласия человека (окно «большая передача»; отказ — ошибка «передача отклонена») */
    net: {
      fetch: (url, o = {}) => netReq("net.fetch", url, o),
      transfer: (url, o = {}) => netReq("net.transfer", url, o),
    },
    cast: { state: () => call("cast.state"), scan: () => call("cast.scan"), connect: (id) => call("cast.connect", String(id)), off: () => call("cast.off") },
    /** адрес обложки Яндекса нужного размера ("200x200", "400x400"…) */
    cover: (uri, size) => (uri ? "https://" + String(uri).replace("%%", size || "200x200") : ""),
  };
  window.Whisper = W;
  widgetBg();
  post({ hello: true });
  addEventListener("load", reportHeight);
})();
