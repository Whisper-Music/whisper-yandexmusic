// tt.js — Trusted Types (CSP: require-trusted-types-for 'script'; trusted-types default whisper-raw). ПЕРВЫЙ скрипт
// каждой страницы, без defer: до него ни одна строка не должна попасть в innerHTML.
// В интерфейс попадает много чужого текста: названия треков, ники друзей и гостей комнат, описания тем. С этим
// правилом движок (WebView2, Chromium) не даёт записать строку в innerHTML / insertAdjacentHTML / outerHTML мимо
// политики — каждая проходит через default ниже. Свои строки (значки, заготовки разметки) она отдаёт как есть,
// без изменений; в строке со скриптом, обработчиком on…, ссылкой javascript: или фреймом вырезает опасное
// и пишет в журнал ошибок (errlog.js). WebKitGTK (Linux) правило не знает — там ничего не меняется.
// Скрипты строкой (eval, setTimeout("…")) запрещены совсем, адреса скриптов (new Worker, importScripts) — только свои.
(() => {
  const tt = window.trustedTypes;
  if (!tt || typeof tt.createPolicy !== "function" || tt.defaultPolicy) return;
  // разбор строки во временном <template> — сам тоже запись в innerHTML, поэтому через свою политику
  // (имя разрешено в CSP; второй раз её создать нельзя — снаружи этим не воспользоваться)
  let raw;
  try { raw = tt.createPolicy("whisper-raw", { createHTML: (s) => s }); } catch { return; }

  const BAD = new Set(["script", "iframe", "frame", "frameset", "object", "embed", "applet", "base", "meta", "link",
    "style", "noscript", "template", "portal", "foreignobject"]);
  const URL_ATTR = new Set(["href", "xlink:href", "src", "srcset", "action", "formaction", "poster", "data", "background", "ping"]);
  // data: — только картинки (заглушки обложек, значки); всё остальное с data:, javascript:, vbscript: — вон
  const badUrl = (v) => {
    const u = String(v).replace(/[\u0000- \u007f-\u009f]/g, "").toLowerCase();
    if (/^(javascript|vbscript):/.test(u)) return true;
    return u.startsWith("data:") && !/^data:image\/(png|jpe?g|gif|webp|avif|bmp|x-icon);/.test(u);
  };

  function clean(s) {
    s = String(s);
    if (!s.includes("<")) return s;                        // без тегов элементов не появится
    const t = document.createElement("template");
    t.innerHTML = raw.createHTML(s);
    const cut = [];
    for (const el of t.content.querySelectorAll("*")) {
      const tag = el.localName.toLowerCase();
      // SVG <animate>/<set>, подменяющие ссылку, — тот же javascript: в обход атрибута
      const anim = (tag === "animate" || tag === "set") && /href/i.test(el.getAttribute("attributeName") || "");
      if (BAD.has(tag) || anim) { cut.push("<" + tag + ">"); el.remove(); continue; }
      for (const a of [...el.attributes]) {
        const n = a.name.toLowerCase();
        if (n.startsWith("on") || n === "srcdoc" || (URL_ATTR.has(n) && badUrl(a.value)) || (n === "style" && /url\s*\(|expression\s*\(/i.test(a.value))) {
          cut.push(n); el.removeAttribute(a.name);
        }
      }
    }
    if (!cut.length) return s;                             // чистая строка — ровно как была (SVG-фрагменты не трогаем)
    // data-tt-probe — проверка из smoke (perf.js): вырезать, но журнал ошибок не засорять
    if (!s.includes("data-tt-probe")) try { console.error("Trusted Types: из разметки вырезано —", [...new Set(cut)].join(", "), "·", s.slice(0, 200)); } catch {}
    return t.innerHTML;
  }

  const sameOrigin = (u) => {
    try { const x = new URL(String(u), location.href); return x.origin === location.origin ? String(u) : null; } catch { return null; }
  };
  try {
    tt.createPolicy("default", {
      createHTML: (s) => clean(s),
      createScript: () => null,                            // скрипт строкой — никогда
      createScriptURL: (u) => {                            // только свои файлы (воркер разбора тем и т. п.)
        const ok = sameOrigin(u);
        if (!ok) try { console.error("Trusted Types: чужой адрес скрипта отклонён —", String(u).slice(0, 200)); } catch {}
        return ok;
      },
    });
  } catch {}
})();
