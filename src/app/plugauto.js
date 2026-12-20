// Плагины: автоматизация (разрешение «automation», app/plugins.js подключает эти действия к общему API).
// Плагин перечисляет в plugin.json → "watch" программы, за которыми следит (до 40 имён: "eldenring.exe", "cs2"…),
// и узнаёт только про них: запущены ли, какая на переднем плане, плюс открыто ли что-то на весь экран (игра, фильм).
// Полного списка программ плагину не видно — Rust (watch.rs, proc_watch) отвечает лишь про имена из списка.
// Опрос — раз в 3 с и только пока включён хоть один плагин с этим разрешением; изменилось — событие "programs".
// Действия: свернуть окно приложения и вернуть его (app.minimize / app.restore); громкость, пауза — через «player».
import { invoke } from "./base.js";
import { showToast } from "./menu.js";

const EVERY = 3000;

export function pluginAuto({ frames, has, send }) {
  const watchOf = (p) => (Array.isArray(p.watch) ? p.watch : []).map((x) => String(x).toLowerCase());
  const last = new Map();             // id плагина → последнее отправленное (JSON)
  let cur = { running: [], foreground: null, fullscreen: false };
  let timer = 0, busy = false;

  const mineOf = (p) => {
    const w = watchOf(p);
    const match = (n) => w.some((x) => x === n || x === n.replace(/\.exe$/, "") || x.replace(/\.exe$/, "") === n.replace(/\.exe$/, ""));
    return { running: cur.running.filter(match), foreground: cur.foreground && match(cur.foreground) ? cur.foreground : null, fullscreen: !!cur.fullscreen };
  };
  const watchers = () => [...frames.values()].filter((f) => f.ready && has(f, "automation"));

  async function poll() {
    const fs = watchers();
    if (!fs.length) { stopPoll(); return; }
    if (busy) return;
    busy = true;
    try {
      const names = [...new Set(fs.flatMap((f) => watchOf(f.p)))].slice(0, 40);
      const r = await invoke("proc_watch", { names });
      cur = { running: (r?.running || []).map(String), foreground: r?.foreground ? String(r.foreground) : null, fullscreen: !!r?.fullscreen };
      for (const f of fs) {
        const s = mineOf(f.p), j = JSON.stringify(s);
        if (last.get(f.p.id + "|" + f.kind) !== j) { last.set(f.p.id + "|" + f.kind, j); send(f, "programs", s); }
      }
    } catch {}
    busy = false;
  }
  function stopPoll() { clearInterval(timer); timer = 0; last.clear(); }
  // зовёт plugins.js, когда меняется состав работающих плагинов (запуск, выключение, разрешения)
  function sync() {
    if (window.__WEB__) return;
    if (watchers().length) { if (!timer) { timer = setInterval(poll, EVERY); setTimeout(poll, 500); } }
    else stopPoll();
  }

  const api = {
    // { running: [имена из watch], foreground: имя | null, fullscreen }
    "auto.state": ["automation", async (fr) => { if (!timer) { sync(); await poll(); } return mineOf(fr.p); }],
    "app.minimize": ["automation", () => invoke("win_minimize").then(() => true)],
    "app.restore": ["automation", (fr) => {
      showToast(`${fr.p.name}: окно возвращено`, 3000);
      return invoke("win_show").then(() => true);
    }],
  };
  return { api, sync };
}
