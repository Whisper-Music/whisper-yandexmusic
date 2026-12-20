// Телефон: вкладки настроек — столбиком значков у правого края, посередине экрана (под большим пальцем), а не лентой
// наверху, до которой надо тянуться. Столбик спрятан за краем: виден только язычок со стрелкой. Открывается
// свайпом влево у правого края (или нажатием на язычок), прячется свайпом вправо, нажатием мимо него или
// выбором вкладки. Над карточками — название открытой вкладки. Сами вкладки прежние (#setTabs, setpage.js):
// кнопки только нажимают их.
const ICON = { look: "i-look", ui: "i-ui", play: "i-play", out: "i-out", int: "i-int", data: "i-data" };
const SEEN = "ym_setrail_seen";                    // столбик уже открывали — язычок больше не подмигивает

function setTabRail() {
  const tabs = document.getElementById("setTabs"), page = document.getElementById("settingsPage");
  const main = document.querySelector(".app > .main"), root = document.documentElement;
  if (!tabs || !page || !main) return;
  const rail = document.createElement("nav");
  rail.className = "msetrail"; rail.setAttribute("aria-label", "Разделы настроек");
  const handle = document.createElement("button");
  handle.type = "button"; handle.className = "msethandle"; handle.title = "Разделы настроек";
  handle.setAttribute("aria-label", "Разделы настроек");
  try { if (!localStorage.getItem(SEEN)) handle.classList.add("hint"); } catch {}
  const title = document.createElement("h2");
  title.className = "msettitle";
  (document.getElementById("setTop") || tabs).after(title);

  let open = false;
  const setOpen = (v) => {
    open = v;
    rail.classList.toggle("open", v); handle.classList.toggle("away", v);
    if (v) { handle.classList.remove("hint"); try { localStorage.setItem(SEEN, "1"); } catch {} }
  };
  handle.onclick = () => setOpen(true);

  const btns = [];
  for (const chip of tabs.querySelectorAll(".chip[data-tab]")) {
    const t = chip.dataset.tab;
    if (!ICON[t]) continue;                                       // «Приложение» на телефоне нет
    const b = document.createElement("button");
    b.type = "button"; b.dataset.tab = t;
    b.title = chip.textContent.trim(); b.setAttribute("aria-label", b.title);
    const ic = document.createElement("span"); ic.className = "mpico " + ICON[t];
    b.append(ic);
    b.onclick = () => { chip.click(); main.scrollTo({ top: 0 }); setTimeout(() => setOpen(false), 350); };
    rail.append(b); btns.push([b, chip]);
  }
  document.body.append(rail, handle);

  const sync = () => {
    let name = "";
    for (const [b, chip] of btns) {
      const on = chip.classList.contains("active");
      b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
      if (on) name = chip.textContent.trim();
    }
    title.textContent = name; title.hidden = !name;              // во время поиска настроек вкладка не выбрана
  };
  const shown = () => {
    const on = main.dataset.page === "settingsBtn";
    root.classList.toggle("m-settings", on);
    if (!on) setOpen(false);
  };
  new MutationObserver(sync).observe(tabs, { subtree: true, attributes: true, attributeFilter: ["class"] });
  new MutationObserver(shown).observe(main, { attributes: true, attributeFilter: ["data-page"] });
  sync(); shown();

  // свайпы: влево у правого края — открыть, вправо — спрятать. Край — 64 px: у самой кромки экрана свайп
  // забирает системный жест «назад», поэтому зона шире
  let s = null;
  document.addEventListener("touchstart", (e) => {
    s = null;
    if (!root.classList.contains("m-settings") || e.touches.length !== 1 || window.mobileOpened?.()) return;
    const t = e.touches[0];
    if (open || t.clientX > innerWidth - 64) s = { x: t.clientX, y: t.clientY };
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    if (!s) return;
    const t = e.touches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (Math.abs(dy) > 30 && Math.abs(dy) > Math.abs(dx)) { s = null; return; }       // это прокрутка
    if (!open && dx < -24 && Math.abs(dx) > Math.abs(dy)) { setOpen(true); s = null; }
    else if (open && dx > 24 && Math.abs(dx) > Math.abs(dy)) { setOpen(false); s = null; }
  }, { passive: true, capture: true });
  // нажали мимо открытого столбика — спрятать
  document.addEventListener("pointerdown", (e) => {
    if (open && !rail.contains(e.target) && !handle.contains(e.target)) setOpen(false);
  }, true);
}

export { setTabRail };
