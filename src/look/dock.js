// Окна других программ у краёв главного окна — только Windows (Rust — dock.rs). Перетащил окно браузера или Telegram
// на окно приложения — у краёв подсказки «Слева / Справа / Снизу»; отпустил у края — окно встаёт туда, а интерфейс
// приложения подвигается (отступы у .app: --dock-l/--dock-r/--dock-b на <html>, класс html.docked). Отвёл прилепленное
// окно от края — оно снова свободное; растянул его за внутренний край — меняется ширина (высота) зоны.
// Чужое окно не встраивается: это обычное окно своей программы, приложение только двигает его следом за собой.
// Раскладку считает страница (прямоугольники в CSS-пикселях от угла окна, под заголовком окна) — dock_layout.
// Настройки — Интерфейс → «Окна других программ» (#dockCard); localStorage ym_dock { on, size, last: { зона: exe } }:
// при запуске окна тех же программ, если открыты, встают на прежние места.
import { $, invoke } from "../app/base.js";
import { showToast } from "../app/menu.js";

const KEY = "ym_dock";
const ZONES = ["left", "right", "bottom"];
const DEF = { left: 380, right: 420, bottom: 280 };
// разумные границы ширины (высоты) зоны: сохранённое за ними — сбрасывается (раньше разворот окна на весь экран
// записывался как растягивание — 1920 пикселей, и приложение сжималось в узкую полосу)
const MINS = 160, MAXS = { left: 900, right: 900, bottom: 700 };
// сколько ширины оставить интерфейсу; меньше COMPACT_AT — на время мини-вид (layout.js → layoutCompact)
const APP_MIN = 520, COMPACT_AT = 820;
let compactOn = false;
const sizeOk = (z, v) => Number.isFinite(v) && v >= MINS && v <= MAXS[z];
const NAMES = { left: "слева", right: "справа", bottom: "снизу" };
const GAP = 8;
const root = document.documentElement;
// браузерная версия, телефон и Linux — без этого (окна двигает только Windows)
const supported = /Windows/.test(navigator.userAgent) && !window.__WEB__ && !root.classList.contains("mobile") && !!window.__TAURI__;

const st = (() => {
  let v = null;
  try { v = JSON.parse(localStorage.getItem(KEY) || "null"); } catch {}
  v = v && typeof v === "object" ? v : {};
  const size = { ...DEF };
  for (const z of ZONES) if (sizeOk(z, v.size?.[z])) size[z] = v.size[z];
  const last = {};
  for (const z of ZONES) if (typeof v.last?.[z] === "string") last[z] = v.last[z];
  return { on: v.on !== false, size, last };
})();
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch {} };
const docked = {};                 // зона → { hwnd, title, exe }
const zoneOf = (hwnd) => ZONES.find((z) => docked[z]?.hwnd === hwnd);
// мини-вид, выбранный самим человеком, — окно маленькое, туда не прилепляем (мини-вид «на время» — можно)
const allowed = () => supported && st.on && (root.dataset.lyUi !== "super" || compactOn);

// ---------- раскладка ----------
function rects(extra) {
  const W = innerWidth, H = innerHeight;
  const tb = $("#titlebar");
  const top = Math.round(tb && tb.offsetParent !== null ? tb.getBoundingClientRect().bottom : 0) || GAP;
  const has = (z) => !!docked[z] || z === extra;
  // интерфейсу всегда остаётся место (APP_MIN, иначе — половина окна): окна по бокам сжимаются поровну
  let L = has("left") ? st.size.left : 0, R = has("right") ? st.size.right : 0;
  const room = Math.max(W - Math.min(APP_MIN, W * 0.5) - GAP * 3, 0);
  if (L + R > room) { const k = room / (L + R); L *= k; R *= k; }
  L = L ? Math.round(Math.max(Math.min(MINS, room / 2), L)) : 0;
  R = R ? Math.round(Math.max(Math.min(MINS, room / 2), R)) : 0;
  const B = has("bottom") ? Math.round(Math.max(Math.min(120, (H - top) * 0.3), Math.min(st.size.bottom, (H - top) * 0.6))) : 0;
  const out = {};
  if (L) out.left = { x: GAP, y: top, w: L, h: H - top - GAP };
  if (R) out.right = { x: W - GAP - R, y: top, w: R, h: H - top - GAP };
  if (B) {
    const x = L ? L + GAP * 2 : GAP, x2 = R ? W - R - GAP * 2 : W - GAP;
    out.bottom = { x, y: H - GAP - B, w: x2 - x, h: B };
  }
  return out;
}
function apply() {
  if (!supported) return;
  const r = rects();
  const on = Object.keys(r).length > 0;
  root.classList.toggle("docked", on);
  root.style.setProperty("--dock-l", (r.left ? r.left.w + GAP : 0) + "px");
  root.style.setProperty("--dock-r", (r.right ? r.right.w + GAP : 0) + "px");
  root.style.setProperty("--dock-b", (r.bottom ? r.bottom.h + GAP : 0) + "px");
  // мало места интерфейсу — мини-вид на время (выбор в «Расположении» не меняется)
  const avail = innerWidth - (r.left ? r.left.w + GAP : 0) - (r.right ? r.right.w + GAP : 0);
  compactOn = on && avail < COMPACT_AT;
  window.layoutCompact?.(compactOn);
  invoke("dock_layout", { rects: r }).catch(() => {});
  paintCard();
}
let raf = 0;
addEventListener("resize", () => { if (!Object.keys(docked).length) return; cancelAnimationFrame(raf); raf = requestAnimationFrame(apply); });

// ---------- подсказки при перетаскивании ----------
let hint = null;
function hintEl() {
  if (hint) return hint;
  hint = document.createElement("div");
  hint.id = "dockHint"; hint.className = "dockhint"; hint.hidden = true;
  hint.innerHTML = `<div class="dzprev"></div><div class="dz l" data-z="left">Слева</div><div class="dz r" data-z="right">Справа</div><div class="dz b" data-z="bottom">Снизу</div>`;
  document.body.append(hint);
  return hint;
}
// зона под курсором: у левой и правой четверти окна — бока, у нижней четверти — низ
function zoneAt(x, y) {
  const W = innerWidth, H = innerHeight;
  if (x < W * 0.22) return "left";
  if (x > W * 0.78) return "right";
  if (y > H * 0.72) return "bottom";
  return null;
}
function showHint(zone) {
  const el = hintEl();
  el.hidden = false;
  for (const d of el.querySelectorAll(".dz")) d.classList.toggle("on", d.dataset.z === zone);
  const pv = el.querySelector(".dzprev"), r = zone ? rects(zone)[zone] : null;
  pv.classList.toggle("on", !!r);
  if (r) Object.assign(pv.style, { left: r.x + "px", top: r.y + "px", width: r.w + "px", height: r.h + "px" });
}
const hideHint = () => { if (hint) hint.hidden = true; };

async function attach(hwnd, zone, quiet) {
  try {
    const info = await invoke("dock_attach", { hwnd, zone });
    for (const z of ZONES) if (docked[z]?.hwnd === hwnd || z === zone) delete docked[z];
    docked[zone] = info;
    // зона — по размеру самого окна (меньше прошлого — уже), в разумных границах
    const v = zone === "bottom" ? info.h : info.w;
    if (!quiet && Number.isFinite(v) && v > 0) st.size[zone] = Math.round(Math.max(MINS, Math.min(MAXS[zone], v)));
    if (info.exe) { st.last[zone] = info.exe; save(); }
    apply();
  } catch (e) {
    if (!quiet) showToast("Не получилось прилепить окно: " + (e?.message || e));
  }
}
function detach(hwnd) {
  const z = zoneOf(hwnd);
  invoke("dock_detach", { hwnd }).catch(() => {});
  if (z) { delete docked[z]; delete st.last[z]; save(); }
  apply();
}

function onDrag(p) {
  if (!allowed() || !p) return hideHint();
  // скрытые закреплённые, открытые наведением, пока окно тащат, прятаться бы не стали — движений мыши нет
  if (p.phase === "move" && p.inside) window.pinPeekClose?.();
  if (p.phase === "move") return p.inside ? showHint(zoneAt(p.x, p.y)) : hideHint();
  hideHint();
  const z0 = zoneOf(p.hwnd);
  // бросили у верхнего края — Windows развернула окно на весь экран: отцепить и не мешать
  if (p.maximized) { if (z0) detach(p.hwnd); return; }
  // прилепленное окно растянули за край — новая ширина (высота) зоны
  if (z0 && p.resized) {
    // не больше 60 % окна и не за границами — растянутое слишком сильно остаётся в пределах
    const v = z0 === "bottom" ? Math.min(p.resized.h, innerHeight * 0.6) : Math.min(p.resized.w, innerWidth * 0.6);
    st.size[z0] = Math.round(Math.max(MINS, Math.min(MAXS[z0], v)));
    save(); apply();
    return;
  }
  const zone = p.inside ? zoneAt(p.x, p.y) : null;
  if (zone) attach(p.hwnd, zone);
  else if (z0) detach(p.hwnd);
}

// ---------- настройки ----------
function paintCard() {
  const card = $("#dockCard");
  if (!card) return;
  card.hidden = !supported;
  const on = $("#dockOn");
  if (on) on.checked = st.on;
  const list = $("#dockList"), state = $("#dockState");
  if (!list || !state) return;
  const zs = ZONES.filter((z) => docked[z]);
  state.textContent = !st.on ? "Выключено" : zs.length ? "" : "Ничего не прилеплено — перетащи окно другой программы к краю этого окна";
  state.hidden = !state.textContent;
  list.replaceChildren(...zs.map((z) => {
    const row = document.createElement("div"); row.className = "dockrow";
    const t = document.createElement("span"); t.className = "dockt";
    t.textContent = docked[z].title || docked[z].exe || "Окно";
    t.title = docked[z].exe || "";
    const where = document.createElement("small"); where.textContent = NAMES[z];
    const b = document.createElement("button"); b.type = "button"; b.className = "nav"; b.textContent = "Отцепить";
    b.onclick = () => detach(docked[z].hwnd);
    row.append(t, where, b);
    return row;
  }));
}
$("#dockOn")?.addEventListener("change", async (e) => {
  st.on = e.target.checked; save();
  if (!st.on) for (const z of ZONES) delete docked[z];
  try { await invoke("dock_start", { on: st.on }); } catch {}
  apply();
  if (st.on) restore();
});

// при запуске — окна тех же программ, если они открыты, на прежние места
async function restore() {
  for (const z of ZONES) {
    const exe = st.last[z];
    if (!exe || docked[z]) continue;
    try {
      const hwnd = await invoke("dock_find", { exe });
      if (hwnd != null && !zoneOf(hwnd)) await attach(hwnd, z, true);
    } catch {}
  }
}

if (supported) {
  const ev = window.__TAURI__.event;
  ev.listen("dock-drag", (e) => onDrag(e.payload));
  // закрыли окно — зона пустеет (в следующий раз программа встанет туда же); забрали его себе, пока приложение
  // свёрнуто (released), — забываем и место, чтобы при запуске оно не прилипало само
  ev.listen("dock-gone", (e) => {
    const z = zoneOf(e.payload?.hwnd);
    if (!z) return;
    delete docked[z];
    if (e.payload?.released) { delete st.last[z]; save(); }
    apply();
  });
  invoke("dock_start", { on: st.on }).then(() => st.on && restore()).catch(() => {});
}
paintCard();

export { apply as dockApply };
