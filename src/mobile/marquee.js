// Мини-плеер: длинное название трека и исполнитель не обрезаются многоточием, а медленно прокручиваются туда и
// обратно (как бегущая строка в плеерах телефонов). Текст ставит main.js (showTrack) — при каждой смене меряем
// заново. Движется только transform внутреннего <span> — без перерисовки панели. Анимации выключены — многоточие.
const root = document.documentElement;
const still = () => root.dataset.anim === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches;

function marquee(el) {
  let busy = false;
  const run = () => {
    busy = true;
    // снять прошлую обёртку: текст снова прямо в элементе
    const inner = el.querySelector(":scope > .mqi");
    if (inner) el.textContent = inner.textContent;
    el.classList.remove("mq");
    const d = el.scrollWidth - el.clientWidth;
    if (d > 4 && !still()) {
      const s = document.createElement("span");
      s.className = "mqi";
      s.textContent = el.textContent;
      el.replaceChildren(s);
      el.style.setProperty("--mqd", `${-d - 8}px`);
      el.style.setProperty("--mqt", `${Math.max(6, (d + 8) / 18 + 4)}s`);   // ~18 px/с плюс паузы на краях
      el.classList.add("mq");
    }
    queueMicrotask(() => { busy = false; });
  };
  new MutationObserver(() => { if (!busy) requestAnimationFrame(run); })
    .observe(el, { childList: true, characterData: true, subtree: true });
  addEventListener("resize", () => requestAnimationFrame(run));
  new MutationObserver(() => requestAnimationFrame(run)).observe(root, { attributes: true, attributeFilter: ["data-anim", "data-style"] });
  requestAnimationFrame(run);
}

function miniMarquee() {
  for (const id of ["pTitle", "pArtist"]) { const el = document.getElementById(id); if (el) marquee(el); }
}

export { miniMarquee };
