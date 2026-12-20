// Плагины: правка интерфейса (разрешение «ui», app/plugins.js подключает эти действия к общему API).
// * Кнопки: в шапке страницы (head), в плеере справа (player) или в боковой панели (side) — по одной на действие,
//   не больше 6 у плагина. Подпись и значок (файл из плагина) задаёт плагин, но во всплывающей подсказке всегда
//   «— плагин «Имя»»: видно, чья кнопка. Можно показывать только на некоторых страницах (pages: ["likes", …]).
//   Нажатие — событие "ui" { button } той странице плагина, что кнопку поставила.
// * Своё оформление (ui.css): CSS как у тем .wmt — без внешних адресов, @import и скриптов (фильтр ядра — cssSafe);
//   так можно переставить кнопки (order), сдвинуть панели (grid), поменять вид. Нельзя трогать сами плагины, окна
//   приложения и аварийные полосы (селекторы с plug / modal / toast / tguard выбрасываются). После применения
//   приложение проверяет, видны ли по-прежнему «закрыть», «свернуть», «пауза» и «Настройки», — что-то пропало,
//   и оформление плагина снимается. Ctrl+Shift+Backspace (аварийный сброс стиля) снимает оформление всех плагинов.
const PLACES = ["head", "player", "side"];
const ESSENTIAL = ["#wClose", "#wMin", "#play", "#settingsBtn"];
const CSS_MAX = 64 * 1024;

export function pluginUi({ str, send, showToast, BASE }) {
  const buttons = new Map();          // id плагина → Map(id кнопки → { el, fr, pages })
  const styles = new Map();           // id плагина → CSS
  const main = document.querySelector(".main");
  const pageNow = () => main?.dataset.page || "";
  const syncPages = () => { for (const m of buttons.values()) for (const b of m.values()) b.el.hidden = !!b.pages && !b.pages.includes(pageNow()); };
  if (main) new MutationObserver(syncPages).observe(main, { attributes: true, attributeFilter: ["data-page"] });

  function place(where, btn) {
    if (where === "player") {
      const pr = document.querySelector(".player .pright"), more = document.getElementById("pMore");
      pr?.insertBefore(btn, more && more.parentNode === pr ? more : null);
    } else if (where === "head") {
      const head = document.querySelector(".main > .head"), pin = document.getElementById("pinBtn");
      head?.insertBefore(btn, pin && pin.parentNode === head ? pin : null);
    } else {
      const side = document.querySelector(".app > .side"), sp = side?.querySelector(":scope > .spacer");
      side?.insertBefore(btn, sp || null);
    }
  }

  // ---------- видны ли обязательные кнопки (как у защиты тем — центр не перекрыт, сам элемент не спрятан) ----------
  function visible(sel) {
    const e = document.querySelector(sel);
    if (!e || !e.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = e.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    const top = document.elementFromPoint(x, y);
    return !top || e.contains(top) || top.closest(".modal, .tmenu, .toast, .qpanel, #full");
  }
  function clean(src) {
    const TC = window.WhisperThemeCss, none = new Set();
    if (!TC) throw new Error("оформление сейчас недоступно");
    const banned = (sel) => /plug|modal|toast|tguard|wplug/i.test(sel);
    const walk = (nodes, depth) => nodes.map(({ prelude, body }) => {
      if (body === null) return "";
      if (prelude[0] === "@") {
        if (/^@(media|supports|container)\b/i.test(prelude) && depth < 3 && TC.cssSafe(prelude, none)) {
          const inner = walk(TC.cssParse(body), depth + 1);
          return inner ? `${prelude} {\n${inner}\n}` : "";
        }
        if (/^@keyframes\s+[\w-]{1,60}$/i.test(prelude)) return TC.cssSafe(body, none) ? `${prelude} {${body}}` : "";
        return "";
      }
      if (banned(prelude) || !TC.cssSafe(prelude, none)) return "";
      const decls = TC.splitDecls(body).filter((d) => TC.cssSafe(d, none)).join(";");
      return decls.trim() ? TC.ruleText(prelude, decls) : "";
    }).filter(Boolean).join("\n");
    return walk(TC.cssParse(src), 0);
  }
  function cssDrop(id) { if (styles.delete(id)) window.DynCss?.remove("plug-" + id); }
  addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.shiftKey && e.key === "Backspace") for (const id of [...styles.keys()]) cssDrop(id);
  }, true);

  const api = {
    // { id, place: head | player | side, label, icon: "файл.svg" из плагина, pages: ["likes", "wave", …] } — поставить или обновить
    "ui.button": ["ui", (fr, o = {}) => {
      const id = String(o.id ?? "");
      if (!/^[a-z0-9-]{1,24}$/.test(id)) throw new Error("id кнопки — латиница, цифры и дефис");
      if (!PLACES.includes(o.place)) throw new Error("место кнопки — head, player или side");
      const label = str(o.label, 40);
      if (!label) throw new Error("нужна подпись");
      const icon = o.icon == null ? "" : String(o.icon);
      if (icon && !/^[\w.-]{1,60}\.(svg|png|webp)$/i.test(icon)) throw new Error("значок — файл плагина .svg, .png или .webp");
      const pages = Array.isArray(o.pages) ? o.pages.slice(0, 12).map((x) => str(x, 30)).filter(Boolean) : null;
      let m = buttons.get(fr.p.id);
      if (!m) buttons.set(fr.p.id, (m = new Map()));
      if (!m.has(id) && m.size >= 6) throw new Error("у плагина не больше 6 кнопок");
      m.get(id)?.el.remove();
      const b = document.createElement("button");
      b.type = "button";
      b.className = { head: "nav pin plughead", player: "plugpbtn", side: "nav plugnav" }[o.place];
      b.dataset.plug = fr.p.id;
      b.title = `${label} — плагин «${fr.p.name}»`;
      b.setAttribute("aria-label", b.title);
      if (icon) b.style.setProperty("--ic", `url("${BASE}${fr.p.base}/${icon}")`);
      if (o.place === "player") { const i = document.createElement("span"); i.className = icon ? "plugic" : "plugtx"; if (!icon) i.textContent = label.slice(0, 2); b.append(i); }
      else b.textContent = label;
      b.onclick = () => send(fr, "ui", { button: id });
      place(o.place, b);
      m.set(id, { el: b, fr, pages });
      syncPages();
      return true;
    }],
    "ui.remove": ["ui", (fr, id) => {
      const m = buttons.get(fr.p.id), b = m?.get(String(id));
      if (!b) return false;
      b.el.remove(); m.delete(String(id));
      return true;
    }],
    // своё оформление; null — убрать. Ответ: сколько символов CSS осталось после фильтра
    "ui.css": ["ui", async (fr, text) => {
      const id = fr.p.id;
      if (text == null || text === "") { cssDrop(id); return 0; }
      if (typeof text !== "string" || text.length > CSS_MAX) throw new Error("CSS — строка до 64 КБ");
      const css = clean(text);
      const before = ESSENTIAL.filter(visible);
      styles.set(id, css);
      window.DynCss.set("plug-" + id, css);
      await new Promise((r) => setTimeout(r, 1200));
      if (styles.get(id) !== css) return css.length;
      const lost = before.filter((s) => !visible(s));
      if (lost.length) {
        cssDrop(id);
        showToast(`Оформление плагина «${fr.p.name}» спрятало кнопки окна или плеера — оно отключено`, 7000, { kind: "err" });
        throw new Error("оформление прячет обязательные кнопки: " + lost.join(", "));
      }
      return css.length;
    }],
  };
  // плагин выключен, удалён или без разрешения — его кнопки и оформление уходят
  function drop(id) {
    for (const b of buttons.get(id)?.values() || []) b.el.remove();
    buttons.delete(id);
    cssDrop(id);
  }
  return { api, drop };
}
