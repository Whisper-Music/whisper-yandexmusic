// Плагины: свои станции в «Жанрах и настроениях» (разрешение «wave», app/plugins.js подключает эти действия к общему API).
// * wave.section({ title, stations }) — вкладка плагина в списке станций (pages/wave.js → renderStations берёт их у
//   window.plugWaveSections). Станция с seed (track:…, artist:…, genre:…, mood:…) — обычная «Моя волна» Яндекса от этого зерна.
// * Станция без seed — подборка плагина: «Моя волна» с зерном plug:<плагин>.<станция>. Когда нужны треки (запуск и дозагрузка,
//   wave.js → window.plugWave), плагину приходит событие "wave" { req, station, recent }, он отвечает wave.feed(req, номера)
//   (до 50 треков Яндекса; данные о треках загружает приложение). Не ответил за 15 с или выключен — станция молчит,
//   при запуске — обычная «Моя волна». Отзывы Яндексу (лайк, пропуск) у таких станций не отправляются: сессии Яндекса нет.
import { ym } from "./base.js";

const SEED = /^(track|artist|album|genre|mood|activity|epoch|user|settingDiversity|settingMoodEnergy|settingLanguage):[\w.:-]{1,60}$/;

export function pluginWave({ frames, has, send, str }) {
  const sections = new Map();       // id плагина → { title, plugin, items: [{ seed, name, plugin }] }
  const pending = new Map();        // номер запроса → { pid, done }
  let seq = 0;
  const changed = () => document.dispatchEvent(new CustomEvent("whisper:wavesections"));
  // страница плагина, которая отвечает за станции: любая готовая с разрешением (страница, карточка или виджет)
  const frameOf = (pid) => [...frames.values()].find((f) => f.p.id === pid && f.ready && has(f, "wave"));

  async function tracksOf(ids) {
    if (!ids.length) return [];
    const got = await ym("tracks", { form: { "track-ids": ids.join(",") } });
    const by = new Map((Array.isArray(got) ? got : []).map((t) => [String(t.id), t]));
    return ids.map((id) => by.get(id.split(":")[0])).filter((t) => t && t.available !== false);
  }

  window.plugWaveSections = () => [...sections.entries()].map(([pid, s]) => ({ key: "plug:" + pid, title: s.title, plugin: s.plugin, items: s.items }));
  // треки для станции плагина; null — плагина нет или он выключен (тогда играет обычная волна)
  window.plugWave = async (seed, recent = []) => {
    const m = /^plug:([a-z0-9][a-z0-9-]{0,47})\.([a-z0-9-]{1,24})$/.exec(String(seed));
    if (!m) return null;
    const fr = frameOf(m[1]);
    if (!fr || !sections.get(m[1])?.items.some((x) => x.seed === seed)) return null;
    const req = ++seq;
    const ids = await new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(req); reject(new Error(`плагин «${fr.p.name}» не ответил`)); }, 15000);
      pending.set(req, { pid: m[1], done: (v) => { clearTimeout(t); resolve(v); } });
      send(fr, "wave", { req, station: m[2], recent: recent.slice(-20).map(String) });
    });
    return tracksOf(ids);
  };

  const api = {
    // { title, stations: [{ id, label, seed? }] } — вкладка плагина; null — убрать
    "wave.section": ["wave", (fr, o) => {
      if (o == null) { if (sections.delete(fr.p.id)) changed(); return true; }
      const title = str(o.title, 30);
      if (!title) throw new Error("нужно название раздела");
      const list = Array.isArray(o.stations) ? o.stations : [];
      if (!list.length || list.length > 40) throw new Error("станций — от 1 до 40");
      const items = list.map((s) => {
        const id = String(s?.id ?? ""), name = str(s?.label, 40), seed = s?.seed == null ? "" : String(s.seed);
        if (!/^[a-z0-9-]{1,24}$/.test(id)) throw new Error("id станции — латиница, цифры и дефис");
        if (!name) throw new Error("у станции нужна подпись");
        if (seed && !SEED.test(seed)) throw new Error("зерно станции — например, genre:rock или track:12345: " + str(seed, 40));
        return { seed: seed || `plug:${fr.p.id}.${id}`, name, plugin: fr.p.name };
      });
      sections.set(fr.p.id, { title, plugin: fr.p.name, items });
      changed();
      return true;
    }],
    // ответ на событие "wave": номера треков Яндекса для станции (до 50)
    "wave.feed": ["wave", (fr, req, v) => {
      const p = pending.get(req);
      if (!p || p.pid !== fr.p.id) throw new Error("такого запроса нет — ответ опоздал");
      pending.delete(req);
      const ids = (Array.isArray(v) ? v : []).map((x) => String(x ?? "").trim()).filter((x) => /^\d{1,15}(:\d{1,15})?$/.test(x)).slice(0, 50);
      p.done(ids);
      return ids.length;
    }],
  };
  // плагин выключен или удалён — его вкладка уходит, ожидающие запросы — пустые
  function drop(pid) {
    if (sections.delete(pid)) changed();
    for (const [k, p] of pending) if (p.pid === pid) { pending.delete(k); p.done([]); }
  }
  return { api, drop };
}
