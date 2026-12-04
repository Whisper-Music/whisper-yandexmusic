// cache.js — кэш приложения (Rust: src-tauri/src/cache.rs). Нескачанные треки на диске:
//   * часто слушаемые (в Rust — «популярные») — дослушанные N раз и больше (считает Rust, по умолчанию 3), живут
//     дольше всех, но держат не больше своей доли кэша (по умолчанию 70%);
//   * текущий плейлист — уже проигранные треки того, что слушается сейчас (альбом, плейлист, лайки);
//     переключился на другое — они удаляются (популярные остаются);
//   * «Моя волна» — последние дослушанные треки волны (по умолчанию 20; Rust сам убирает старые).
// Трек «дослушан», когда сыграла половина (или 4 минуты) — тогда Rust решает, класть ли его в кэш, и качает сам.
// Играет кэш main.js → play(): тем же ymlocal://, что и скачанные (window.appCache.has). Без интернета — сразу из кэша.
// Настройки — карточка «Кэш» во вкладке «Воспроизведение»: приоритет «Популярные треки» (больше места Моей волне) /
// «Любимые треки» (больше места часто слушаемым) — это наборы чисел PRESET; «Сохранять текущий плейлист»; полоса —
// сколько места занято и чем. «Настроить подробно…» (openDetails, adopt #cacheMoreBox): общий размер (Выкл — кэш
// очищен), сколько треков волны хранить, доля часто слушаемых, прослушиваний до «часто слушаемого», затухание.
import { fill, invoke } from "../app/base.js";
import { plural } from "../app/list.js";
import { modal } from "../app/menu.js";
import { trackMin } from "../library/downloads.js";
(() => {
  const W = window.Whisper;
  if (!W) return;
  const $c = (id) => document.getElementById(id);
  const ids = new Set();
  let limitMb = 1024, keepPl = true;

  // Описание треков из кэша (название, исполнители, обложка — как у скачанных, main.js trackMin): Rust хранит только
  // файлы, а без сети «Лайки» и очередь «играть скачанное» (offlineLikes) показывают и кэш. localStorage ym_cache_meta,
  // лишнее (трек ушёл из кэша) чистится при загрузке списка.
  const MKEY = "ym_cache_meta";
  let meta = {};
  try { meta = JSON.parse(localStorage.getItem(MKEY) || "{}") || {}; } catch { meta = {}; }
  const saveMeta = () => { try { localStorage.setItem(MKEY, JSON.stringify(meta)); } catch {} };
  const pruneMeta = () => {
    let ch = false;
    for (const k of Object.keys(meta)) if (!ids.has(k)) { delete meta[k]; ch = true; }
    if (ch) saveMeta();
  };

  window.appCache = {
    has: (id) => limitMb > 0 && ids.has(String(id)),
    enabled: () => limitMb > 0,
    // трек лёг в кэш заранее (prefetch.js): играет с диска, а без сети виден в «Лайках» с описанием.
    // Список заново: Rust мог убрать старые загруженные заранее (их держится несколько) — иначе play() искал бы их на диске
    remember: async (id, t) => {
      id = String(id);
      await loadIds();
      ids.add(id);
      if (t?.title && typeof trackMin === "function") { meta[id] = { ...trackMin(t), _at: Date.now() }; saveMeta(); }
      refreshInfo();
    },
    forget: (id) => { ids.delete(String(id)); delete meta[String(id)]; saveMeta(); invoke("cache_forget", { id: String(id) }).catch(() => {}); },
    ids: () => [...ids],
    // треки кэша с описанием — новые сверху (без описания не показываем: не знаем даже названия)
    tracks: () => limitMb > 0
      ? [...ids].filter((id) => meta[id]?.title).map((id) => ({ ...meta[id], id })).sort((a, b) => (b._at || 0) - (a._at || 0))
      : [],
  };

  async function loadIds() {
    try { ids.clear(); for (const id of await invoke("cache_ids")) ids.add(String(id)); pruneMeta(); } catch {}
  }

  // ---------- что слушается: ключ плейлиста ----------
  // Плейлист — то, что слушается по порядку: альбом, плейлист, лайки, артист. Волна, комната и одиночные треки — нет
  // (прошлый плейлист при переходе на них очищается). У волны свой счёт — последние N треков (isWave).
  function ctxKey() {
    const c = W.player.state().context || {};
    if (!["album", "playlist", "likes", "artist"].includes(c.type)) return null;
    const id = String(c.id || W.queue.list()?.[0]?.id || "");
    return (c.type + ":" + id).replace(/[^A-Za-z0-9:_-]/g, "").slice(0, 120) || null;
  }
  // играет «Моя волна» (и волны по артисту, альбому, жанру — yandex.js: context.type "radio")
  const isWave = () => W.player.state().context?.type === "radio";

  // ---------- дослушан ли трек ----------
  let started = null, reported = "", source = "", pending = null, pendT = 0;
  // Трек играет потоком из сети, а кэшу нужен его файл: Rust качает его целиком отдельно. Посреди трека на слабом
  // соединении эта вторая загрузка отнимала канал у плеера — звук замолкал на несколько секунд. Теперь ждём, пока
  // плеер сам догрузит трек до конца, а если переключили раньше — качаем через 15 с после старта следующего.
  const loadedAll = () => {
    try {
      const a = typeof audio !== "undefined" ? audio : null;
      if (!a || a._native) return true;                 // свой движок качает трек сам, целиком
      const d = a.duration, b = a.buffered;
      return d > 0 && b.length > 0 && b.end(b.length - 1) >= d - 0.5;
    } catch { return true; }
  };
  W.on("start", ({ track: t }) => {
    if (pending) { const job = pending; pending = null; clearTimeout(pendT); pendT = setTimeout(() => send(job), 15000); }
    started = t ? String(t.id) : null; reported = "";
    // трек уже в кэше, а описания нет (попал туда до того, как описание стали сохранять) — дописываем
    if (started && ids.has(started) && !meta[started] && t.title && typeof trackMin === "function") { meta[started] = { ...trackMin(t), _at: Date.now() }; saveMeta(); }
  });
  W.on("source", ({ source: s }) => { source = s || ""; });
  setInterval(() => {
    if (pending && loadedAll()) { const job = pending; pending = null; send(job); }
    if (!started || reported === started) return;      // считаем и при выключенном кэше: счётчик «популярных» пригодится
    const s = W.player.state(), m = W.player.media();
    if (String(s.track?.id ?? "") !== started || m.loading || m.pending) return;
    const dur = m.duration || (s.track?.durationMs || 0) / 1000;
    if (!(s.position >= Math.min(240, dur > 0 ? dur * 0.5 : 60))) return;
    reported = started;
    const id = started;
    if (!/^\d{1,20}$/.test(id)) return;                    // не трек Яндекса
    // скачан или играет из архива — в кэш не нужен (но прослушивание посчитается для «популярных»)
    const downloaded = (typeof got !== "undefined" && got.has(id)) || source === "archive" || source === "local";
    const job = { id, ctx: keepPl ? ctxKey() : null, wave: isWave(), downloaded, tr: s.track };
    // играет потоком из сети и ещё не догружен — файл для кэша возьмём позже (см. loadedAll)
    if (!downloaded && source === "provider" && !ids.has(id) && !loadedAll()) { pending = job; return; }
    send(job);
  }, 3000);
  function send({ id, ctx, wave, downloaded, tr }) {
    invoke("cache_played", { id, ctx, wave, downloaded })
      .then((inCache) => {
        if (inCache) {
          ids.add(id);
          if (tr?.title && typeof trackMin === "function") { meta[id] = { ...trackMin(tr), _at: Date.now() }; saveMeta(); }
        } else if (!downloaded) { ids.delete(id); if (meta[id]) { delete meta[id]; saveMeta(); } }
        refreshInfo();
      })
      .catch(() => {});
  }
  // prefetch.js: не качать следующий, пока текущий сам ещё грузится из сети и запаса впереди мало. Плеер Chromium
  // не тянет трек до конца сразу — держит запас и докачивает по ходу, поэтому «догружен целиком» бывает только под конец.
  // Запас в 30 с и больше — канала хватает на двоих (трек 320 кбит/с, а не весь канал).
  const ahead = () => {
    try {
      const a = audio, b = a.buffered, t = a.currentTime;
      for (let k = 0; k < b.length; k++) if (b.start(k) <= t + 0.5 && b.end(k) > t) return b.end(k) - t;
    } catch {}
    return 0;
  };
  window.appCache.streaming = () => (source === "provider" || source === "archive") && !loadedAll() && ahead() < 30;

  // ---------- настройки ----------
  const mb = (n) => (n >= 1024 * 1024 * 1024 ? (n / 1024 / 1024 / 1024).toFixed(1).replace(".", ",") + " ГБ" : Math.round(n / 1024 / 1024) + " МБ");
  const plural = (n, f) => { const a = n % 100, b = n % 10; return a > 10 && a < 20 ? f[2] : b === 1 ? f[0] : b >= 2 && b <= 4 ? f[1] : f[2]; };
  let infoTimer = 0;
  function refreshInfo() {
    clearTimeout(infoTimer);
    infoTimer = setTimeout(async () => {
      let i;
      try { i = await invoke("cache_info"); } catch (e) { if ($c("cacheNote")) $c("cacheNote").textContent = "Кэш недоступен: " + (e?.message || e); return; }
      limitMb = i.limit_mb; keepPl = i.playlist;
      paint(i);
    }, 150);
  }
  function paint(i) {
    if (!$c("cacheCard")) return;
    for (const b of $c("cacheLimit").querySelectorAll(".chip")) b.classList.toggle("active", +b.dataset.v === i.limit_mb);
    $c("cachePl").checked = i.playlist;
    $c("cachePl").disabled = i.limit_mb === 0;
    if ($c("pfOn")) $c("pfOn").disabled = i.limit_mb === 0;      // загрузка заранее (prefetch.js) кладёт трек в кэш
    $c("cachePath").textContent = i.dir;
    $c("cachePath").title = i.dir;
    for (const b of $c("cacheWave").querySelectorAll(".chip")) {
      b.classList.toggle("active", +b.dataset.v === i.wave_max);
      b.disabled = i.limit_mb === 0;
    }
    $c("cacheNote").textContent = i.limit_mb === 0 ? "Кэш выключен."
      : i.count ? `${i.count} ${plural(i.count, ["трек", "трека", "треков"])} · занято ${mb(i.bytes)} из ${mb(i.limit_mb * 1024 * 1024)}`
      : "Пока пусто — треки появятся, когда ты их послушаешь.";
    paintBar(i);
    paintMore(i);
    $c("cacheClear").disabled = !i.count;
  }
  // приоритет в карточке — готовые наборы; свои числа из «Настроить подробно…» не совпадут ни с одним — не горит ни один
  const PRESET = { wave: { popShare: 40, waveMax: 50 }, fav: { popShare: 70, waveMax: 20 } };
  const chips = (id, v, off) => { for (const b of $c(id)?.querySelectorAll(".chip") || []) { b.classList.toggle("active", +b.dataset.v === v); b.disabled = !!off; } };
  function paintMore(i) {
    const off = i.limit_mb === 0;
    for (const [k, pr] of Object.entries(PRESET)) {
      const b = $c("cacheMode")?.querySelector(`.chip[data-v="${k}"]`);
      if (b) { b.classList.toggle("active", i.pop_share === pr.popShare && i.wave_max === pr.waveMax); b.disabled = off; }
    }
    const r = $c("cacheShare");
    if (r && document.activeElement !== r) { r.value = String(i.pop_share); fill(r); }
    if (r) r.disabled = off;
    if ($c("cacheShareVal")) $c("cacheShareVal").textContent = (r ? r.value : i.pop_share) + "%";
    chips("cachePlays", i.pop_plays, off);
    chips("cacheHalf", Math.round(i.half_plays), off);
  }
  // полоса занятого места: популярные, плейлист, волна — доли от лимита; подпись под ней — сколько каждого
  function paintBar(i) {
    const bar = $c("cacheBar"), leg = $c("cacheLegend");
    if (!bar || !leg) return;
    const lim = i.limit_mb * 1024 * 1024;
    bar.hidden = leg.hidden = !(i.limit_mb > 0 && i.count > 0);
    if (bar.hidden) return;
    const part = (b) => Math.min(100, (b / Math.max(lim, i.bytes, 1)) * 100).toFixed(2) + "%";
    bar.querySelector('[data-k="pop"]').style.width = part(i.pop_bytes);
    bar.querySelector('[data-k="pl"]').style.width = part(i.pl_bytes);
    bar.querySelector('[data-k="wave"]').style.width = part(i.wave_bytes);
    const row = (k, n, b) => { const el = leg.querySelector(`[data-k="${k}"]`); el.hidden = !n; el.querySelector("b").textContent = `${n} · ${mb(b)}`; };
    row("pop", i.popular, i.pop_bytes);
    row("pl", i.pl_count, i.pl_bytes);
    row("wave", i.wave_count, i.wave_bytes);
    leg.querySelector('[data-k="free"] b').textContent = mb(Math.max(0, lim - i.bytes));
  }
  async function config(args) {
    try {
      const left = await invoke("cache_config", { limitMb: null, playlist: null, waveMax: null, popShare: null, popPlays: null, halfPlays: null, ...args });
      ids.clear(); for (const id of left) ids.add(String(id));
    } catch (e) { $c("cacheNote").textContent = "Не удалось сохранить: " + (e?.message || e); }
    refreshInfo();
  }
  if ($c("cacheCard")) {
    $c("cacheLimit").addEventListener("click", async (e) => {
      const b = e.target.closest(".chip");
      if (!b) return;
      const v = +b.dataset.v;
      if (v === 0 && ids.size && !(await modal({ title: "Выключить кэш?", text: "Треки из кэша будут удалены с диска. Скачанные треки останутся.", ok: "Выключить", danger: true }))) return;
      config({ limitMb: v });
    });
    $c("cachePl").onchange = (e) => config({ playlist: e.target.checked });
    $c("cacheWave").addEventListener("click", (e) => {
      const b = e.target.closest(".chip");
      if (b && !b.disabled) config({ waveMax: +b.dataset.v });
    });
    // приоритет: «Популярные треки» — больше места Моей волне, «Любимые треки» — часто слушаемым
    $c("cacheMode")?.addEventListener("click", (e) => {
      const b = e.target.closest(".chip");
      const pr = b && !b.disabled && PRESET[b.dataset.v];
      if (pr) config({ popShare: pr.popShare, waveMax: pr.waveMax });
    });
    // «Настроить подробно…»: блок #cacheMoreBox на время окна переезжает в него со всеми обработчиками
    $c("cacheMore")?.addEventListener("click", () => {
      window.openDetails?.({
        title: "Кэш — подробно",
        sub: "Сколько места занимает кэш и как он делит его между часто слушаемыми, текущим плейлистом и Моей волной",
        adopt: [$c("cacheMoreBox")],
      });
      refreshInfo();
    });
    const share = $c("cacheShare");
    if (share) {
      share.addEventListener("input", () => { fill(share); $c("cacheShareVal").textContent = share.value + "%"; });
      share.addEventListener("change", () => config({ popShare: +share.value }));
    }
    $c("cachePlays")?.addEventListener("click", (e) => {
      const b = e.target.closest(".chip");
      if (b && !b.disabled) config({ popPlays: +b.dataset.v });
    });
    $c("cacheHalf")?.addEventListener("click", (e) => {
      const b = e.target.closest(".chip");
      if (b && !b.disabled) config({ halfPlays: +b.dataset.v });
    });
    $c("cacheOpen").onclick = () => invoke("cache_open_dir").catch((e) => { $c("cacheNote").textContent = "Не удалось открыть папку: " + (e?.message || e); });
    $c("cacheClear").onclick = async () => {
      if (!(await modal({ title: "Очистить кэш?", text: "Треки из кэша будут удалены с диска. Скачанные треки останутся.", ok: "Очистить", danger: true }))) return;
      try { await invoke("cache_clear"); ids.clear(); } catch (e) { $c("cacheNote").textContent = "Не удалось очистить: " + (e?.message || e); }
      refreshInfo();
    };
    // вкладку открыли — свежие цифры
    document.querySelector('.chip[data-tab="play"]')?.addEventListener("click", refreshInfo);
  }

  loadIds();
  refreshInfo();
})();
