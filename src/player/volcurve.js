// volcurve.js — как положение ползунка громкости превращается в громкость звука (Звук → «Вывод и качество» →
// «Громкость ползунком»). Ухо слышит громкость по логарифму: каждые −10 дБ — «вдвое тише». Линейная шкала прячет
// всё полезное в нижние 20–30 % ползунка, а верхняя половина почти ничего не меняет.
// «По экспоненте» (по умолчанию) — шкала в децибелах: ползунок делит поровну диапазон 40 дБ, каждые 25 % — вдвое
// громче или тише на слух; 1 % — тише всего, но слышно (−39,6 дБ, как 1 % линейной шкалы), 0 % — тишина.
// (Была ползунок³ — на 14 % уже −51 дБ, ниже не слышно ничего: тихие уровни не настраивались.)
// window.volume — ПОЛОЖЕНИЕ ползунка (0…1): его двигают колесо, клавиши, консоль, «Слушать вместе», режим сна,
// профили устройств, телевизор (у телевизора своя шкала — ему положение и уходит, cast.js). В звук его переводит
// только volGain() — в outVol (core.js) и в затухании DJ-перехода (transitions.js).
// Сменили режим — на слух громкость не меняется: положения ползунка пересчитываются (volume.js → setVolCurve и
// событие whisper:volcurve для sleep.js и devprofile.js — у них свои сохранённые громкости).
const KEY = "ym_volcurve", VER_KEY = "ym_volcurve_v", VER = "2";
const RANGE_DB = 40;
const clamp = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const CURVES = {
  exp: [
    (p) => (p <= 0 ? 0 : 10 ** (((p - 1) * RANGE_DB) / 20)),
    // тише нижней границы — всё равно 1 %, а не тишина: звук был — пусть и останется
    (g) => (g <= 0 ? 0 : Math.max(0.01, 1 + (20 * Math.log10(g)) / RANGE_DB)),
  ],
  lin: [(p) => p, (g) => g],
  cube: [(p) => p * p * p, (g) => Math.cbrt(g)],      // прошлая «экспонента» — только для перевода сохранённого
};
let mode = "exp";
const volGain = (p = window.volume) => CURVES[mode][0](clamp(p));
const volCurve = () => mode;
// положение в шкале from → положение в шкале to с той же громкостью на слух
const volConvert = (from, to) => (p) => clamp(CURVES[to][1](CURVES[from][0](clamp(p))));
function volCurveSet(to) {
  if (to !== "exp" && to !== "lin") return;
  mode = to;
  try { localStorage.setItem(KEY, to); localStorage.setItem(VER_KEY, VER); } catch {}
}

// Сохранённые положения ползунка — в шкалу этой версии, чтобы после обновления звук остался тем же:
// не было настройки — громкость была линейной; «exp» без версии 2 — это была кубическая шкала.
// Успевает раньше всех читателей: модуль импортирует volume.js, а volume.js — sleep.js и devprofile.js;
// ym_vol main.js читает уже после модулей.
(() => {
  let m = null, v = null;
  try { m = localStorage.getItem(KEY); v = localStorage.getItem(VER_KEY); } catch {}
  if (m === "lin" || (m === "exp" && v === VER)) { mode = m; if (v !== VER) volCurveSet(m); return; }
  const cv = volConvert(m === "exp" ? "cube" : "lin", "exp");
  const v01 = (x) => typeof x === "number" && x >= 0 && x <= 1;
  const num = (k) => {
    try { const s = localStorage.getItem(k); const x = s === null ? NaN : parseFloat(s); if (v01(x)) localStorage.setItem(k, String(cv(x))); } catch {}
  };
  const obj = (k, fix) => {
    try { const o = JSON.parse(localStorage.getItem(k) || "null"); if (o && typeof o === "object") { fix(o); localStorage.setItem(k, JSON.stringify(o)); } } catch {}
  };
  num("ym_vol"); num("ym_lastvol");
  obj("ym_sleep", (o) => { if (v01(o.vol)) o.vol = cv(o.vol); if (v01(o.prev)) o.prev = cv(o.prev); });
  obj("ym_devprof", (o) => { for (const p of Object.values(o.map || {})) if (p && v01(p.vol)) p.vol = Math.round(cv(p.vol) * 100) / 100; });
  volCurveSet("exp");
})();

export { volConvert, volCurve, volCurveSet, volGain };
