// Вывод на телевизор (DLNA / UPnP; Rust — dlna.rs). Выбирать телевизор — плагин «Телевизор» (Whisper-Music/whisper-plugins,
// plugins/tv; разрешение «cast» → app/plugins.js → window.cast.scan / pick / off / state). Без плагина телевизор
// не выбрать, и всё ниже спит. Здесь — только сам вывод.
//
// Как и свой движок (engine.js), это «плеер» со свойствами и событиями <audio>: core.js (makeAudio) создаёт его, пока
// выбран телевизор, и дальше работает как с обычным — очередь, «Далее», перемотка, история, Discord и т. п. не знают,
// что звук идёт из телевизора. Трек задаётся источником и номером (setTrack); файл берёт Rust и сам отдаёт его
// телевизору по локальной сети, а приложение — пульт: Play / Pause / Seek и громкость.
// Состояние телевизора опрашивается раз в секунду: пауза и запуск с пульта телевизора видны и здесь; трек доиграл
// (телевизор остановился у конца) — ended, как у обычного плеера. Остановили раньше конца — это пауза.
// Громкость: меняется только ползунком громкости приложения — нормализация и переходы громкость телевизора не трогают.
// Следующий трек очереди передаётся телевизору заранее (dlna_next → SetNextAVTransportURI): «Далее» на пульте и
// переход без паузы. Телевизор сам перешёл на него (опрос видит его ключ) — для приложения это конец трека, а
// dlna_cast, увидев тот же номер, ничего не перезапускает (dlna.rs → adopt).
import { COVER_W, invoke, lsJSON } from "../app/base.js";
import { showToast } from "../app/menu.js";
import { play } from "./core.js";
(() => {
  const KEY = "ym_cast";
  const $c = (id) => document.getElementById(id);
  let dev = null;                    // { id, name, model, volume } — подключённый телевизор
  let found = [], scanning = false, scanned = false;
  let last = lsJSON(KEY, { name: "" }, (v) => v && typeof v === "object");
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ name: dev?.name || last.name || "" })); } catch {} };

  const coverOf = (t) => (t?.coverUri ? "https://" + String(t.coverUri).replace("%%", "400x400") : null);
  // Нет обложки Яндекса (свой трек, из архива) — телевизору та же заглушка, что в приложении (assets/cover-w.jpg,
  // белый знак приложения): один раз берём её байты через холст (JPEG 400×400); отдаёт её телевизору Rust (/c/…).
  // своя обложка трека (owntracks.js, ymlocal://…/cover/…) — тоже байтами: телевизор адреса приложения не откроет
  const imgBytes = (src) => new Promise((res) => {
    const im = new Image();
    im.crossOrigin = "anonymous";
    im.onload = () => {
      try {
        const c = document.createElement("canvas");
        c.width = c.height = 400;
        c.getContext("2d").drawImage(im, 0, 0, 400, 400);
        c.toBlob((b) => (b ? b.arrayBuffer().then((a) => res(Array.from(new Uint8Array(a))), () => res(null)) : res(null)), "image/jpeg", 0.9);
      } catch { res(null); }
    };
    im.onerror = () => res(null);
    im.src = src;
  });
  const artOf = async (t) => { const own = window.studioCover?.(t?.id); return (own && (await imgBytes(own))) || placeholderArt(); };
  let artP = null;
  const placeholderArt = () => (artP ||= new Promise((res) => {
    const im = new Image();
    im.onload = () => {
      try {
        const c = document.createElement("canvas");
        c.width = c.height = 400;
        c.getContext("2d").drawImage(im, 0, 0, 400, 400);
        c.toBlob((b) => (b ? b.arrayBuffer().then((a) => res(Array.from(new Uint8Array(a))), () => res(null)) : res(null)), "image/jpeg", 0.9);
      } catch { res(null); }
    };
    im.onerror = () => res(null);
    im.src = COVER_W;
  }).then((v) => { if (!v) artP = null; return v; }));
  const artistOf = (t) => (Array.isArray(t?.artists) ? t.artists.map((a) => a?.name).filter(Boolean).join(", ") : "");
  const albumOf = (t) => String((Array.isArray(t?.albums) && t.albums[0]?.title) || "").slice(0, 200);
  const metaOf = (t) => ({ title: String(t?.title || "Трек"), artist: artistOf(t), album: albumOf(t), cover: coverOf(t) });

  class CastAudio extends EventTarget {
    constructor() {
      super();
      this._native = true; this._cast = true;
      this._track = null; this._meta = null; this._loaded = false; this._req = 0;
      this._pos = 0; this._at = 0; this._start = 0; this._dur = NaN; this._vol = 1; this._uv = null;
      this.paused = true; this.ended = false; this.seeking = false; this.readyState = 0; this.error = null;
      this.crossOrigin = null; this.preservesPitch = true; this.defaultPlaybackRate = 1; this.sinkId = "";
      this.onplay = this.onpause = this.onplaying = this.onended = this.ontimeupdate = this.onseeked = null;
      this._poll = null; this._tick = null; this._busy = false; this._sawPlay = false;
      this._state = ""; this._loadAt = 0; this._kick = 0;
    }
    _emit(type) {
      try { this["on" + type]?.call(this, new Event(type)); } catch (e) { console.error(e); }
      this.dispatchEvent(new Event(type));
    }
    get src() { return this._track ? `cast:${this._track.kind}/${this._track.id}` : ""; }
    set src(v) { if (!v) this._unload(); }
    get currentSrc() { return this.src; }
    get duration() { return this._dur; }
    // между опросами позиция идёт сама — ползунок не дёргается раз в секунду
    get currentTime() {
      if (!this._loaded || this.paused || this.seeking) return this._pos;
      const t = this._pos + (performance.now() - this._at) / 1000;
      return this._dur > 0 ? Math.min(t, this._dur) : t;
    }
    set currentTime(t) {
      t = Math.max(0, Number(t) || 0);
      if (!this._loaded) { this._start = t; this._pos = t; return; }
      if (Math.abs(t - this.currentTime) < 0.5) return;
      this._pos = t; this._at = performance.now(); this.seeking = true; this.ended = false;
      this._want = t; this._seekAt = performance.now();
      // Перетаскивание ползунка (особенно пальцем) — десятки перемоток в секунду. Телевизор выполняет их по одной,
      // а пока догружает место впереди, следующие отвергает — и вперёд не перематывалось. Поэтому: пауза 200 мс
      // после последнего движения, одна команда за раз, и в конце — именно последнее место.
      clearTimeout(this._seekT);
      this._seekT = setTimeout(() => this._seekRun(), 200);
    }
    async _seekRun() {
      if (this._seekBusy) return;
      this._seekBusy = true;
      try {
        // Android-телевизоры по 3–6 с загружают трек (TRANSITIONING) и всё это время перемотку отвергают
        for (let tries = 0; tries < 16 && this._want !== null; tries++) {
          const t = this._want; this._want = null;
          try { await invoke("dlna_seek", { pos: t }); }
          catch (e) {
            // «Transition not available» — телевизор ещё занят прошлой перемоткой: повтор чуть позже
            console.warn("Телевизор:", e);
            if (this._want === null) this._want = t;
            await new Promise((r) => setTimeout(r, 600));
          }
        }
      } finally {
        this._want = null; this._seekBusy = false;
        this.seeking = false; this._at = performance.now(); this._seekAt = performance.now();
        this._emit("seeked"); this._emit("timeupdate");
      }
    }
    get volume() { return this._vol; }
    // громкость телевизора — за ползунком приложения (window.volume), а не за каждым множителем громкости
    set volume(v) {
      this._vol = Math.max(0, Math.min(1, Number(v) || 0));
      const u = Math.max(0, Math.min(1, Number(window.volume) || 0));
      if (this._uv === null) { this._uv = u; return; }
      if (Math.abs(u - this._uv) < 0.005) return;
      this._uv = u;
      if (!dev?.volume) return;
      clearTimeout(this._volT);
      this._volT = setTimeout(() => invoke("dlna_volume", { v: u }).catch(() => {}), 150);
    }
    get playbackRate() { return 1; }
    set playbackRate(v) { if (Number(v) !== 1) showToast("На телевизоре скорость не меняется", 4000); }
    setSinkId() { return Promise.resolve(); }
    setTrack(tr, start = 0, durHint = 0) {
      this._unload();
      const t = queue[current];
      this._track = tr; this._start = start; this._pos = start; this.ended = false; this.error = null;
      this._dur = durHint > 0 ? durHint : NaN;
      this._meta = metaOf(t);
      this._key = String(t?.id ?? "");
      this._t = t;
    }
    play() {
      if (!this._track) return Promise.reject(Object.assign(new Error("нет трека"), { name: "NotSupportedError" }));
      if (!this._loaded) return this._load();
      if (!this.paused) return Promise.resolve();
      this.paused = false; this._at = performance.now(); this._emit("play");
      return invoke("dlna_play").then(() => this._emit("playing"), (e) => { this.paused = true; this._emit("pause"); throw new Error(String(e)); });
    }
    pause() {
      if (this.paused) return;
      this._pos = this.currentTime;
      this.paused = true;
      if (this._loaded && this._state !== "STOPPED") this._pauseTv(this._req);
      this._emit("pause");
    }
    async _pauseTv(my, tries = 0) {
      try { await invoke("dlna_pause"); }
      catch (e) {
        if (/Transition not available/i.test(String(e)) && tries < 8 && my === this._req && this.paused) {
          setTimeout(() => this._pauseTv(my, tries + 1), 700);
        }
      }
    }
    load() { if (!this._track) this._unload(); }
    removeAttribute(name) { if (name === "src") this._unload(); }
    _unload() {
      this._req++;
      clearInterval(this._poll); clearInterval(this._tick); this._poll = this._tick = null;
      this._loaded = false; this._track = null; this.paused = true; this.readyState = 0; this._sawPlay = false;
      this._tok = ""; this._nextTok = ""; clearTimeout(this._nextT);
      this._state = ""; this._kick = 0;
    }
    async _load() {
      const my = ++this._req, tr = this._track, m = this._meta || {};
      if (!dev) throw Object.assign(new Error("телевизор не подключён"), { name: "Error" });
      this.paused = false; this._emit("play");
      try {
        const art = m.cover ? null : await artOf(this._t);
        if (my !== this._req) throw Object.assign(new Error("устарело"), { name: "AbortError" });
        this._tok = await invoke("dlna_cast", {
          device: dev.id, kind: tr.kind, id: tr.id, key: this._key || null, quality: tr.quality || null,
          title: m.title || "", artist: m.artist || "", album: m.album || null, cover: m.cover || null, art,
          dur: this._dur > 0 ? this._dur : 0, start: this._start || 0,
        });
      } catch (e) {
        // «устарело» — Rust уже отдал телевизору трек новее (dlna.rs, CAST_GEN): этот запрос просто отменён
        if (my !== this._req || /^устарело/.test(String(e?.message || e))) throw Object.assign(new Error("устарело"), { name: "AbortError" });
        this.paused = true;
        const msg = String(e?.message || e);
        this.error = Object.assign(new Error(msg.replace(/^LOCAL:\s*/, "")), { name: /^LOCAL:/.test(msg) ? "NotSupportedError" : "Error" });
        if (this.error.name !== "NotSupportedError") {
          showToast(`Телевизор не включил трек: ${this.error.message}`, 9000, { kind: "err", action: { label: "Отключить", fn: () => off() } });
        }
        this._emit("pause");
        this._emit("error");
        throw this.error;
      }
      if (my !== this._req) throw Object.assign(new Error("устарело"), { name: "AbortError" });
      this._loaded = true; this.readyState = 4; this._pos = this._start || 0; this._at = performance.now(); this._loadAt = performance.now();
      this._emit("loadedmetadata");
      if (this.paused) invoke("dlna_pause").catch(() => {});        // пауза нажата, пока телевизор загружал
      else this._emit("playing");
      this._tick = setInterval(() => { if (!this.paused) this._emit("timeupdate"); }, 250);
      this._poll = setInterval(() => this._status(my), 1000);
      this._nextT = setTimeout(() => this.prepNext(), 3000);     // сначала пусть заиграет этот
    }
    // Следующий трек очереди — телевизору заранее. Только то, что телевизор может взять сам: трек Яндекса или
    // скачанный/из кэша (свои версии студии, замены и треки комнаты включает приложение, когда этот доиграет).
    async prepNext() {
      if (!this._loaded || !this._tok || !dev) return;
      const my = this._req;
      // трек — из очереди приложения по номеру: upcoming() отдаёт сущность ядра (без coverUri, альбомов и _room),
      // с ней телевизору уходило «пустое» описание, а то и ничего — и пульт считал текущий трек последним
      const up = window.Whisper?.queue?.upcoming?.(1)?.[0];
      const nx = up && Number.isInteger(up.index) ? queue[up.index] : null;
      const id = nx ? String(nx.id ?? "") : "";
      if (!nx || !/^\d+$/.test(id) || nx._room || window.studioReplacement?.(id)) return;
      const local = got.has(id) || !!window.appCache?.has(id);
      const m = metaOf(nx);
      try {
        const art = m.cover ? null : await artOf(nx);
        const tok = await invoke("dlna_next", {
          after: this._tok, kind: local ? "local" : "ym", id, key: id, quality: window.ymQuality?.() || "high",
          title: m.title, artist: m.artist, album: m.album || null, cover: m.cover || null, art,
          dur: (nx.durationMs || 0) / 1000,
        });
        if (my === this._req) this._nextTok = tok;
      } catch (e) {
        // часть телевизоров не умеет SetNextAVTransportURI — тогда следующий включает приложение, когда этот доиграет
        if (!/устарело/.test(String(e))) console.warn("Телевизор: следующий трек заранее не передан —", e);
      }
    }
    async _status(my) {
      if (this._busy || my !== this._req) return;
      this._busy = true;
      let s = null;
      try { s = await invoke("dlna_status"); } catch {}
      this._busy = false;
      if (!s || my !== this._req || this.seeking) return;
      // телевизор ещё не дошёл до нового места после перемотки — его старое место не возвращает ползунок назад
      if (performance.now() - (this._seekAt || 0) < 3000 && Math.abs(s.pos - this.currentTime) > 3) s.pos = 0;
      // телевизор сам перешёл на заранее переданный следующий трек («Далее» на пульте или этот доиграл):
      // для приложения это конец трека — оно включит следующий, а dlna_cast узнает его и ничего не перезапустит
      if (s.track && this._nextTok && s.track === this._nextTok && s.track !== this._tok) {
        this._sawPlay = false; this._nextTok = "";
        this._pos = this._dur > 0 ? this._dur : this._pos; this.ended = true; this.paused = true;
        clearInterval(this._poll); clearInterval(this._tick);
        this._emit("pause"); this._emit("ended");
        return;
      }
      if (s.dur > 0) this._dur = s.dur;
      const state = s.state;
      this._state = state;
      // телевизор взял трек, но так и не заиграл (остановился, пока загружал): ещё раз Play — через 6 с и через 14 с.
      // Без этого приложение ждало вечно — полоска шла, звука не было, следующий не включался
      if (!this._sawPlay && !this.paused && state === "STOPPED") {
        const wait = performance.now() - this._loadAt;
        if ((wait > 6000 && this._kick === 0) || (wait > 14000 && this._kick === 1)) {
          this._kick++;
          invoke("dlna_play").catch(() => {});
        } else if (wait > 24000 && this._kick === 2) {
          this._kick++;
          this.paused = true; this._loaded = false; this._start = 0;
          clearInterval(this._poll); clearInterval(this._tick);
          showToast("Телевизор не начал играть трек — нажми «Играть», чтобы попробовать ещё раз", 8000, { kind: "err" });
          this._emit("pause");
          return;
        }
      }
      if (state === "PLAYING") {
        this._sawPlay = true;
        if (s.pos > 0 || this._pos < 2) { this._pos = s.pos; this._at = performance.now(); }
        if (this.paused) { this.paused = false; this._emit("play"); this._emit("playing"); }     // включили с пульта
      } else if (state === "PAUSED_PLAYBACK") {
        if (s.pos > 0) this._pos = s.pos;
        if (!this.paused) { this.paused = true; this._emit("pause"); }
      } else if ((state === "STOPPED" || state === "NO_MEDIA_PRESENT") && this._sawPlay && !this.paused
        // часть телевизоров на время перемотки вперёд (догружают это место) отвечает STOPPED — это не «остановили с пульта»
        && performance.now() - (this._seekAt || 0) > 6000) {
        const at = this.currentTime;
        // остановился у конца — трек доиграл; раньше — остановили с пульта: это пауза
        if (this._dur > 0 && at >= this._dur - 4) {
          this._sawPlay = false;
          this._pos = this._dur; this.ended = true; this.paused = true;
          this._emit("pause"); this._emit("ended");
        } else {
          this._pos = at; this.paused = true; this._loaded = false;   // «Играть» загрузит трек заново с этого места
          this._start = at;
          clearInterval(this._poll); clearInterval(this._tick);
          this._emit("pause");
        }
      }
    }
  }

  window.cast = { on: () => !!dev, device: () => dev, create: () => new CastAudio() };
  // очередь поменялась (перемешали, переставили, «играть следующим») — следующий трек телевизору заново
  let qT = 0;
  window.Whisper?.on?.("queue", () => {
    clearTimeout(qT);
    qT = setTimeout(() => { if (audio?._cast) audio.prepNext?.(); }, 1500);
  });

  // ---------- подключение ----------
  // трек переезжает с того же места; на паузе — остаётся на паузе
  function moveTrack() {
    if (current < 0 || !queue[current]) return;
    const pos = audio?.currentTime || 0, was = !!audio && !audio.paused;
    play(current, pos, true, !was);
  }
  function pick(d) {
    if (dev?.id === d.id) return;
    dev = d; save(); paint();
    showToast(`Звук идёт на «${d.name}»`, 4000, { kind: "ok" });
    moveTrack();
  }
  async function off() {
    if (!dev) return;
    const pos = audio?.currentTime || 0, was = !!audio && !audio.paused;
    dev = null; paint();
    await invoke("dlna_stop").catch(() => {});
    if (current >= 0 && queue[current]) play(current, pos, true, !was);
  }
  async function scan() {
    if (scanning) return;
    scanning = true; paint();
    try { found = await invoke("dlna_scan"); }
    catch (e) { found = []; console.warn("Поиск телевизоров:", e); }
    scanning = false; scanned = true; paint();
  }

  // ---------- состояние для плагина «Телевизор» ----------
  // плагин слушает whisper:cast (app/plugins.js → событие "cast") и спрашивает state()
  const state = () => ({
    device: dev ? { id: dev.id, name: dev.name, model: dev.model || "" } : null,
    found: found.map((d) => ({ id: d.id, name: d.name, model: d.model || "" })),
    scanning, scanned, last: last.name || "",
  });
  function paint() {
    document.documentElement.classList.toggle("casting", !!dev);
    document.dispatchEvent(new CustomEvent("whisper:cast"));
  }
  Object.assign(window.cast, {
    state, scan: async () => { await scan(); return state(); },
    pick: (id) => { const d = found.find((f) => f.id === id) || (dev?.id === id ? dev : null); if (!d) throw new Error("телевизор не найден — поищи ещё раз"); pick(d); return state(); },
    off: async () => { await off(); return state(); },
  });
  paint();
  window.castOff = off;
})();
