// Телефон: «что играет» — в уведомление плеера Android (шторка, экран блокировки, кнопки наушников) и обратно.
// Уведомление и фоновую службу держит Android-часть (MediaService.kt); страница сообщает ей трек, паузу и место
// в треке через мост WhisperAndroid.media(json), а нажатия в уведомлении приходят в window.whisperMediaAction.
// iPhone — то же через WhisperIOS.media(json) (mobile.js → Swift-плагин whisper-ios: экран блокировки, Пункт управления).
// «Что играет» — только из ядра (Whisper.player.watch / state, как traymini.js и obs.js), без переменных main.js.
(() => {
  const W = window.Whisper;
  const A = window.WhisperAndroid || window.WhisperIOS;
  if (!window.isMobile || !A?.media || !W?.player) return;

  let last = "", queued = false, forceNext = false;

  function snapshot() {
    const p = W.player.state(), t = p.track;
    return {
      title: t ? t.title + (t.version ? ` (${t.version})` : "") : "",
      artist: t ? t.artists.map((a) => a.name).filter(Boolean).join(", ") : "",
      album: t?.album?.title || "",           // магнитола в машине (Bluetooth) показывает и альбом
      cover: t ? W.cover(t, 400) || "" : "",
      duration: Math.round((p.duration || 0) * 1000),
      position: Math.round((p.position || 0) * 1000),
      playing: !!p.playing,
    };
  }

  // несколько изменений подряд — одна отправка; место в треке Android дальше считает сам (по скорости 1×),
  // поэтому заново шлём его только после перемотки (force) или когда поменялось что-то ещё
  function push(force) {
    if (force) forceNext = true;
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      const s = snapshot();
      const key = JSON.stringify({ ...s, position: 0 });
      const f = forceNext; forceNext = false;
      if (!f && key === last) return;
      last = key;
      try { A.media(JSON.stringify(s)); } catch {}
    });
  }
  W.player.watch(push);
  push(true);

  // Откуда взялась пауза. Внезапные паузы на Bluetooth — почти всегда не наши: команда с наушников/магнитолы
  // (AVRCP, датчик уха, обрыв связи) или звук забрало другое приложение (аудиофокус — WebView ставит паузу сам).
  // Пишем источник в журнал ошибок (Настройки → Данные), чтобы следующий такой случай было видно.
  const WHO = {
    noisy: "устройство отключилось (наушники, машина)", notification: "кнопка в уведомлении",
    "com.android.bluetooth": "команда с Bluetooth-устройства", "com.android.systemui": "шторка / экран блокировки",
  };
  let cause = null, touched = 0;
  const mark = () => { touched = Date.now(); };
  addEventListener("pointerdown", mark, true);
  addEventListener("keydown", mark, true);
  // Паузу из кода (наша кнопка, сон, «Слушать вместе»…) видно по вызову pause(); паузу, которую ставит сам WebView
  // (потеря аудиофокуса), — нет: так их и различаем. Для своих запоминаем, откуда вызвали.
  const nativePause = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.pause = function () {
    this._wPause = { at: Date.now(), from: (new Error().stack || "").split("\n").slice(2, 4).map((s) => s.trim().replace(/^at /, "").replace(/\(?[a-z]+:\/\/[^/]+\//g, "")).join(" ← ") };
    return nativePause.call(this);
  };
  // плеер — new Audio() вне разметки: до document его события не доходят, поэтому слушаем каждый элемент сам,
  // с первого play()
  const seen = new WeakSet(), nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (!seen.has(this)) { seen.add(this); this.addEventListener("pause", onPause); }
    return nativePlay.call(this);
  };
  function onPause(e) {
    const el = e.target, at = Date.now();
    if (!(el instanceof HTMLMediaElement) || el.ended) return;
    const src = el.currentSrc, mine = el._wPause && at - el._wPause.at < 500 ? el._wPause : null;
    // на смене трека плеер тоже «встаёт на паузу» — считаем только паузы, которые продержались
    setTimeout(() => {
      if (!el.paused || el.ended || el.currentSrc !== src || !W.player.state().track) return;
      const bg = document.hidden ? "в фоне" : "окно открыто";
      if (cause && at - cause.at < 2000) {
        const pkg = cause.src.split(":")[0];
        window.errLog?.add("Пауза", WHO[pkg] || WHO[cause.src] || `команда от ${pkg || "?"}`, `${cause.src} · ${bg}`);
      } else if (!mine) {
        window.errLog?.add("Пауза", "звук забрало другое приложение, звонок или уведомление (аудиофокус)", bg);
      } else if (at - touched > 2000 && !window.sleepActive?.()) {
        window.errLog?.add("Пауза", "приложение остановило само", `${mine.from} · ${bg}`);
      }
    }, 1500);
  }

  // нажатия в уведомлении / на наушниках (MainActivity.kt → MediaService.onAction)
  window.whisperMediaAction = (a, posMs, from) => {
    const P = W.player;
    if (from) cause = { src: String(from), at: Date.now() };
    if (a === "play") P.play();
    else if (a === "pause") P.pause();
    else if (a === "next") P.next();
    else if (a === "prev") P.prev();
    else if (a === "seek" && Number.isFinite(+posMs)) { P.seek(+posMs / 1000); push(true); }
  };
})();
