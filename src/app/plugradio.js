// Плагины: интернет-радио (plugin.json → "radio": адреса станций; каждый — разрешение «radio:<адрес>», как сайты).
// Поток принимает Rust (radio.rs: проверка адреса по plugins.json, буфер, ICY-названия), здесь — MediaSource: куски
// звука из radio_read в SourceBuffer, свой <audio> (громкость и устройство вывода — как у плеера). Играет одна станция.
// * Пока играет радио, нижняя панель — его: обложка-радио, вместо названия — что играет на станции (или «Радио»), вместо
//   автора — станция; «Играть/пауза» управляет радио, перемотки и лайков нет (html.radio-on). «Вперёд»/«Назад» и любой
//   трек из списка включают музыку — радио выключается, панель возвращается к треку.
// * Станции плагинов (radio.stations) — вкладка «Радио» в «Жанрах и настроениях» (pages/wave.js → window.plugRadioSection);
//   кнопка списка пишет «Радио «…» · сменить». Изменения — событие whisper:radio.
// Форматы — какие понимает MediaSource: MP3 и AAC (большинство станций); Ogg/Opus — нет.
import { ICON, invoke } from "./base.js";
import { showToast } from "./menu.js";
import { syncIcons } from "./nav.js";
import { showTrack } from "../player/core.js";

const W = window.Whisper;
const $ = (s) => document.querySelector(s);
const COVER = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7a5cff"/><stop offset="1" stop-color="#ff5fa2"/></linearGradient></defs><rect width="64" height="64" rx="10" fill="url(#g)"/><g fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><rect x="12" y="24" width="40" height="26" rx="5"/><path d="M20 24 42 14"/><circle cx="40" cy="37" r="6"/><path d="M19 33h9M19 41h9"/></g></svg>');

// тип потока → тип для MediaSource (по заголовку станции, иначе по окончанию адреса)
function mseType(mime, url) {
  const m = String(mime || "").toLowerCase(), u = String(url || "").toLowerCase().split("?")[0];
  if (/mpeg|mp3/.test(m) || (!m && u.endsWith(".mp3"))) return "audio/mpeg";
  if (/aac/.test(m) || (!m && /\.aacp?$/.test(u))) return "audio/aac";
  if (/mp4|m4a/.test(m)) return 'audio/mp4; codecs="mp4a.40.2"';
  return m || "audio/mpeg";
}
// «схема://имя[:порт]» — как radio_origin в plugins.rs
const originOf = (url) => { try { const u = new URL(url); return `${u.protocol}//${u.hostname.toLowerCase()}${u.port ? ":" + u.port : ""}`; } catch { return ""; } };

export function pluginRadio({ frames, granted, send, str }) {
  let cur = null;                   // { id, pid, sid, plugin, name, title, url, a, ms, sb, paused }
  const lists = new Map();          // id плагина → { fr, plugin, items: [{ id, label, url }] } — станции для «Жанров и настроений»
  const changed = () => document.dispatchEvent(new CustomEvent("whisper:radio"));
  const stateOf = (pid) => (cur ? { on: true, paused: !!cur.paused, name: cur.name, title: cur.title || "", station: cur.pid === pid ? cur.sid : undefined, url: cur.pid === pid ? cur.url : undefined } : { on: false });
  const tell = () => { for (const f of frames.values()) if (f.ready && granted(f.p).some((g) => g.startsWith("radio:"))) send(f, "radio", stateOf(f.p.id)); };
  const vol = () => { const m = window.audio; return m && !m._native ? m.volume : Math.max(0, Math.min(1, W?.player.state().volume ?? 1)); };

  // ---------- нижняя панель — радио ----------
  function paint() {
    document.documentElement.classList.toggle("radio-on", !!cur);
    if (!cur) return;
    const t = $("#pTitle"), a = $("#pArtist"), cv = $("#cover");
    if (t) t.textContent = cur.title || "Радио";
    if (a) a.textContent = `${cur.name} · радио`;
    if (cv && cv.getAttribute("src") !== COVER) cv.src = COVER;
    const meta = $(".player .pinfo .meta");
    if (meta) meta.title = `${cur.name} — радио от плагина «${cur.plugin}»`;
    const icon = cur.paused ? ICON.play : ICON.pause;
    for (const id of ["#play", "#fPlay"]) { const b = $(id); if (b) b.innerHTML = icon; }
    document.body.classList.toggle("is-playing", !cur.paused);
  }
  // радио выключилось — панель снова показывает трек очереди (как был, на паузе)
  function restore() {
    document.documentElement.classList.remove("radio-on");
    const meta = $(".player .pinfo .meta");
    if (meta) meta.removeAttribute("title");
    const t = window.queue?.[window.current];
    try { if (t) showTrack(t, window.audio?.currentTime || 0); } catch {}
    try { syncIcons(); } catch {}
  }

  function stop(quiet) {
    const c = cur;
    if (!c) return;
    cur = null;
    c.dead = true;
    invoke("radio_close", { id: c.id }).catch(() => {});
    try { c.a.pause(); c.a.removeAttribute("src"); c.a.load(); } catch {}
    try { URL.revokeObjectURL(c.src); } catch {}
    restore(); tell(); changed();
    if (!quiet) showToast(`Радио «${c.name}» выключено`, 2500);
  }
  const append = (c, buf) => new Promise((res, rej) => {
    const done = () => { c.sb.removeEventListener("error", bad); res(); };
    const bad = () => { c.sb.removeEventListener("updateend", done); rej(new Error("поток не декодируется")); };
    c.sb.addEventListener("updateend", done, { once: true });
    c.sb.addEventListener("error", bad, { once: true });
    try { c.sb.appendBuffer(buf); } catch (e) { c.sb.removeEventListener("updateend", done); c.sb.removeEventListener("error", bad); rej(e); }
  });
  const removeOld = (c, to) => new Promise((res) => {
    try { c.sb.addEventListener("updateend", res, { once: true }); c.sb.remove(0, to); } catch { res(); }
  });
  // насос: забираем звук у Rust и кладём в MediaSource; играть начинаем, когда набралось ~1,5 с
  async function pump(c) {
    while (!c.dead) {
      let buf;
      try { buf = await invoke("radio_read", { id: c.id }); }
      catch (e) { if (!c.dead) { showToast(`Радио «${c.name}»: ${String(e?.message || e)}`, 6000, { kind: "err" }); stop(true); } return; }
      if (c.dead) return;
      if (!buf || !buf.byteLength) continue;
      try {
        await append(c, buf);
      } catch (e) {
        if (e?.name === "QuotaExceededError" && c.a.currentTime > 10) { await removeOld(c, c.a.currentTime - 5); continue; }
        if (!c.dead) { showToast(`Радио «${c.name}»: ${String(e?.message || e)}`, 6000, { kind: "err" }); stop(true); }
        return;
      }
      const b = c.a.buffered;
      if (!b.length) continue;
      const start = b.start(0), end = b.end(b.length - 1);
      if (!c.started && end - start > 1.5) { c.started = true; if (!c.paused) c.a.play().catch(() => {}); }
      // отстали от эфира больше чем на 20 с (не после паузы) — догоняем; старое (больше минуты назад) — убираем
      if (!c.paused && end - c.a.currentTime > 20) c.a.currentTime = end - 3;
      if (c.a.currentTime - start > 60) await removeOld(c, c.a.currentTime - 30);
    }
  }

  async function play(fr, url, o = {}) {
    url = str(url, 500);
    if (!/^https?:\/\//i.test(url)) throw new Error("адрес станции — http:// или https://");
    if (!granted(fr.p).some((g) => g.startsWith("radio:"))) throw new Error("плагину не разрешено радио");
    // iPhone: обычного MediaSource нет, есть ManagedMediaSource (iOS 17.1+) — тот же API
    const MS = window.MediaSource || window.ManagedMediaSource;
    if (!MS) throw new Error("радио здесь не поддерживается");
    stop(true);
    const r = await invoke("radio_open", { plugin: fr.p.id, url });
    const type = mseType(r?.mime, url);
    if (!MS.isTypeSupported(type)) {
      invoke("radio_close", { id: r.id }).catch(() => {});
      throw new Error(`формат станции не поддерживается (${str(r?.mime, 40) || "неизвестный"}) — играют MP3 и AAC`);
    }
    W?.player.pause();
    const a = new Audio(), ms = new MS(), src = URL.createObjectURL(ms);
    // ManagedMediaSource играет только без AirPlay-ссылки (иначе sourceopen не придёт)
    if (MS !== window.MediaSource) a.disableRemotePlayback = true;
    a.src = src;
    await new Promise((res) => ms.addEventListener("sourceopen", res, { once: true }));
    const sb = ms.addSourceBuffer(type);
    try { sb.mode = "sequence"; } catch {}
    const sid = typeof o?.station === "string" ? o.station : "";
    const c = { id: r.id, pid: fr.p.id, sid, plugin: fr.p.name, name: str(o?.name, 80) || str(r?.name, 80) || "Радио", title: "", url, a, ms, sb, src, paused: false };
    cur = c;
    a.volume = vol();
    window.outBind?.(a);
    // пауза от системы (наушники отключили и т. п.) — показать паузу
    a.addEventListener("pause", () => { if (cur === c && !c.dead && !c.paused) { c.paused = true; paint(); tell(); changed(); } });
    paint(); tell(); changed();
    pump(c);
    return stateOf(fr.p.id);
  }
  function toggle() {
    const c = cur; if (!c) return;
    c.paused = !c.paused;
    if (c.paused) c.a.pause();
    else {
      // после паузы — сразу в эфир, а не с места паузы
      const b = c.a.buffered;
      if (b.length) c.a.currentTime = Math.max(b.start(0), b.end(b.length - 1) - 2);
      c.a.play().catch(() => {});
    }
    paint(); tell(); changed();
  }

  // «Играть/пауза» (и в плеере на весь экран) управляет радио, пока оно играет; остальные кнопки — как обычно
  for (const id of ["#play", "#fPlay"]) {
    document.querySelector(id)?.addEventListener("click", (e) => { if (cur) { e.stopImmediatePropagation(); e.preventDefault(); toggle(); } }, true);
  }
  // Пробел и медиаклавиши (keynav.js, трей) зовут togglePlay — их тоже перехватываем, пока играет радио
  document.addEventListener("keydown", (e) => {
    if (!cur || e.code !== "Space" || e.target.closest?.("input, textarea, [contenteditable]") || document.querySelector(".modal")) return;
    e.stopImmediatePropagation(); e.preventDefault(); toggle();
  }, true);
  // включили музыку в плеере — радио уступает; плеер перерисовал свой трек поверх радио — вернуть радио
  W?.on("play", () => { if (cur) stop(true); });
  W?.on("track", () => { if (cur) requestAnimationFrame(paint); });
  W?.on("volume", () => { if (cur) cur.a.volume = vol(); });
  document.addEventListener("whisper:output", () => { if (cur) window.outBind?.(cur.a); });
  window.__TAURI__?.event?.listen("radio-meta", (e) => {
    if (!cur || e.payload?.id !== cur.id) return;
    cur.title = str(e.payload.title, 200);
    paint(); tell(); changed();
  });

  // ---------- станции в «Жанрах и настроениях» ----------
  window.radioNow = () => (cur ? { name: cur.name, title: cur.title, paused: cur.paused, plugin: cur.plugin } : null);
  window.plugRadioSection = () => {
    if (!lists.size && !cur) return null;
    const items = [];
    if (cur) items.push({ name: "Выключить радио", reset: true, pick: () => stop() });
    for (const [pid, l] of lists) for (const s of l.items) {
      items.push({
        name: s.label, plugin: l.plugin, active: !!cur && cur.pid === pid && (cur.sid === s.id || cur.url === s.url),
        pick: () => play(l.fr, s.url, { name: s.label, station: s.id }).catch((e) => showToast(`Радио «${s.label}»: ${String(e?.message || e)}`, 6000, { kind: "err" })),
      });
    }
    return { key: "radio", title: "Радио", items };
  };

  const api = {
    // включить станцию: адрес — из "radio" в plugin.json (и выданный человеком); { name } — подпись станции
    "radio.play": [null, (fr, url, o) => play(fr, url, o)],
    "radio.stop": [null, (fr) => { if (cur && cur.pid === fr.p.id) stop(); return true; }],
    "radio.state": [null, (fr) => stateOf(fr.p.id)],
    // станции плагина во вкладке «Радио» «Жанров и настроений»: [{ id, label, url }] (до 30; адреса — только выданные)
    "radio.stations": [null, (fr, list) => {
      const g = granted(fr.p).filter((x) => x.startsWith("radio:")).map((x) => x.slice(6));
      if (!g.length) throw new Error("плагину не разрешено радио");
      if (list == null) { if (lists.delete(fr.p.id)) changed(); return true; }
      const arr = Array.isArray(list) ? list : [];
      if (arr.length > 30) throw new Error("станций — не больше 30");
      const items = arr.map((s) => {
        const id = String(s?.id ?? ""), label = str(s?.label, 40), url = str(s?.url, 500);
        if (!/^[a-z0-9-]{1,24}$/.test(id)) throw new Error("id станции — латиница, цифры и дефис");
        if (!label) throw new Error("у станции нужна подпись");
        if (!g.includes(originOf(url))) throw new Error("адрес станции не выдан плагину: " + str(url, 80));
        return { id, label, url };
      });
      if (items.length) lists.set(fr.p.id, { fr, plugin: fr.p.name, items }); else lists.delete(fr.p.id);
      changed();
      return true;
    }],
  };
  // плагин выключен или удалён — его станция выключается, станции уходят из списка
  function drop(pid) {
    if (cur && cur.pid === pid) stop(true);
    if (lists.delete(pid)) changed();
  }
  return { api, drop, stop };
}
