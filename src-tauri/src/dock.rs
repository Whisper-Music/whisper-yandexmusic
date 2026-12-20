//! Окна других программ у краёв главного окна (look/dock.js): перетащил браузер или Telegram к левому, правому или нижнему
//! краю — окно встаёт туда, а интерфейс приложения сжимается и освобождает ему место. Только Windows.
//!
//! Чужое окно НЕ встраивается (SetParent) и не получает владельца (GWLP_HWNDPARENT): так делают «настоящие» док-панели,
//! но между процессами это хрупко (фокус, ввод, Chromium), а с владельцем Windows закрыла бы прилепленный Telegram
//! вместе с нашим окном — и при падении приложения тоже. Здесь окно остаётся обычным окном своей программы, приложение
//! только двигает его (SetWindowPos, без ожидания — зависшая программа нас не держит):
//!   * хук событий Windows (SetWinEventHook, свой поток с очередью сообщений): начало/конец перетаскивания любого окна,
//!     передний план, сворачивание, скрытие и закрытие;
//!   * пока чужое окно тащат — раз в 40 мс положение курсора внутри нашего окна уходит в страницу (событие «dock-drag»),
//!     она рисует подсказки зон и решает, куда окно встанет (dock_attach);
//!   * раскладку считает страница (dock_layout: прямоугольники в CSS-пикселях от угла окна), здесь они переводятся
//!     в пиксели экрана и пересчитываются при каждом движении и изменении размера главного окна (relayout из shell.rs);
//!   * главное окно тащат или растягивают — прилепленные стоят на месте, отпустили — сразу встают по новому месту
//!     и размеру (начало/конец перетаскивания нашего окна; смена места без перетаскивания — разворот, Win+стрелки —
//!     ловится событием смены места нашего окна, хук только на наш процесс);
//!   * главное окно на передний план — прилепленные поднимаются над ним; свернули или спрятали в трей — сворачиваются
//!     и они; окно закрыли — событие «dock-gone»; прилепленное развернули само (Alt+Tab), пока приложение свёрнуто, —
//!     оно отцепляется («dock-gone» с released): иначе приложение держало бы под него место;
//!   * перетаскивание прилепленного: «двигали» или «растягивали» — по ходу (размер тот же, место другое — двигали),
//!     а не по итогу: Windows, бросив окно у верхнего края, разворачивает его, и это не растягивание зоны.
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use tauri::AppHandle;

pub const ZONES: [&str; 3] = ["left", "right", "bottom"];

#[derive(Deserialize, Clone, Copy, Debug)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Serialize, Clone, Debug)]
pub struct Info {
    pub hwnd: i64,
    pub zone: String,
    pub title: String,
    pub exe: String,
    /// размер окна в момент прилипания (CSS-пиксели) — зона берёт его, а не прошлую ширину
    pub w: f64,
    pub h: f64,
}

fn zone_ok(z: &str) -> Result<&'static str, String> {
    ZONES.iter().find(|x| **x == z).copied().ok_or_else(|| "зона — left, right или bottom".to_string())
}

/// Включить или выключить (Настройки → Интерфейс → «Окна других программ»). Выключение отпускает все окна.
#[tauri::command]
pub fn dock_start(app: AppHandle, on: bool) -> Result<bool, String> {
    imp::start(app, on)
}

/// Прилепить окно hwnd (его прислало событие «dock-drag») к зоне. Ответ — что это за окно.
#[tauri::command]
pub fn dock_attach(hwnd: i64, zone: String) -> Result<Info, String> {
    let z = zone_ok(&zone)?;
    imp::attach(hwnd, z)
}

/// Отпустить окно: оно остаётся там, где стоит, и дальше живёт само.
#[tauri::command]
pub fn dock_detach(hwnd: i64) {
    imp::detach(hwnd);
}

/// Раскладка от страницы: зона → прямоугольник в CSS-пикселях от левого верхнего угла окна.
#[tauri::command]
pub fn dock_layout(rects: HashMap<String, Rect>) -> Result<(), String> {
    let mut out = Vec::new();
    for (k, r) in rects {
        let z = zone_ok(&k)?;
        if !(r.w.is_finite() && r.h.is_finite() && r.x.is_finite() && r.y.is_finite()) || r.w < 40.0 || r.h < 40.0 {
            continue;
        }
        out.push((z, r));
    }
    imp::layout(out);
    Ok(())
}

/// Что прилеплено сейчас (карточка в настройках).
#[tauri::command]
pub fn dock_list() -> Vec<Info> {
    imp::list()
}

/// Окно программы exe (имя файла, «telegram.exe») — чтобы вернуть прошлую раскладку при запуске. Самое большое видимое.
#[tauri::command]
pub fn dock_find(exe: String) -> Option<i64> {
    let e = exe.to_ascii_lowercase();
    if !(1..=64).contains(&e.len()) || !e.bytes().all(|c| c.is_ascii_alphanumeric() || b" ._+-".contains(&c)) {
        return None;
    }
    imp::find(&e)
}

/// Главное окно сдвинули или поменяли размер (shell.rs → on_window_event): прилепленные — следом.
pub fn relayout() {
    imp::apply_all();
}

fn emit(ev: &str, v: serde_json::Value) {
    if let Some(app) = imp::app() {
        use tauri::Emitter;
        let _ = app.emit(ev, v);
    }
}

#[cfg(windows)]
mod imp {
    use super::{emit, json, Info, Rect};
    use std::sync::{Mutex, OnceLock};
    use tauri::{AppHandle, Manager};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, POINT, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    use windows::Win32::System::Threading::{
        GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
    use windows::Win32::UI::HiDpi::GetDpiForWindow;
    use windows::Win32::UI::WindowsAndMessaging::*;

    const EV_FOREGROUND: u32 = 0x0003;
    const EV_MOVESIZESTART: u32 = 0x000A;
    const EV_MOVESIZEEND: u32 = 0x000B;
    const EV_MINIMIZESTART: u32 = 0x0016;
    const EV_MINIMIZEEND: u32 = 0x0017;
    const EV_DESTROY: u32 = 0x8001;
    const EV_SHOW: u32 = 0x8002;
    const EV_HIDE: u32 = 0x8003;
    const EV_LOCATIONCHANGE: u32 = 0x800B;

    struct Docked {
        hwnd: isize,
        zone: &'static str,
        /// прямоугольник от угла клиентской области главного окна, в пикселях экрана (видимая рамка, без невидимых краёв)
        rel: Option<(i32, i32, i32, i32)>,
        title: String,
        exe: String,
    }
    struct Drag {
        hwnd: isize,
        start: (i32, i32, i32, i32),
        last: (i32, i32, bool),
        /// окно сдвинулось при том же размере — значит, его тащат, а не растягивают
        moved: bool,
    }
    #[derive(Default)]
    struct State {
        on: bool,
        main: isize,
        docked: Vec<Docked>,
        drag: Option<Drag>,
        /// раскладка от страницы в CSS-пикселях — пересчитывается в пиксели экрана при смене масштаба
        rects: Vec<(&'static str, Rect)>,
        /// главное окно сейчас тащат или растягивают — прилепленные ждут, пока отпустят
        main_moving: bool,
    }

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static STARTED: OnceLock<()> = OnceLock::new();
    fn st() -> std::sync::MutexGuard<'static, State> {
        static S: OnceLock<Mutex<State>> = OnceLock::new();
        S.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn app() -> Option<&'static AppHandle> {
        APP.get()
    }

    fn h(v: isize) -> HWND {
        HWND(v as _)
    }

    pub fn start(app: AppHandle, on: bool) -> Result<bool, String> {
        let main = app.get_webview_window("main").ok_or("нет главного окна")?;
        let hw = main.hwnd().map_err(|e| e.to_string())?;
        let _ = APP.set(app);
        {
            let mut s = st();
            s.main = hw.0 as isize;
            s.on = on;
            if !on {
                s.docked.clear();
                s.drag = None;
            }
        }
        if on && STARTED.set(()).is_ok() {
            std::thread::Builder::new().name("dock-hook".into()).spawn(hook_thread).map_err(|e| e.to_string())?;
        }
        Ok(on)
    }

    fn hook_thread() {
        // SAFETY: хуки и таймеры принадлежат этому потоку, сообщения разбираются здесь же до конца работы приложения
        unsafe {
            let flags = WINEVENT_OUTOFCONTEXT;
            let _a: HWINEVENTHOOK = SetWinEventHook(EV_FOREGROUND, EV_MINIMIZEEND, None, Some(on_event), 0, 0, flags);
            let _b: HWINEVENTHOOK = SetWinEventHook(EV_DESTROY, EV_HIDE, None, Some(on_event), 0, 0, flags);
            // смена места — только наших окон (иначе это поток событий от всех окон системы)
            let _c: HWINEVENTHOOK = SetWinEventHook(EV_LOCATIONCHANGE, EV_LOCATIONCHANGE, None, Some(on_moved), GetCurrentProcessId(), 0, flags);
            SetTimer(None, 0, 40, Some(on_tick));
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    fn own_process(w: HWND) -> bool {
        let mut pid = 0u32;
        // SAFETY: только номер процесса окна
        unsafe {
            GetWindowThreadProcessId(w, Some(&mut pid));
            pid == GetCurrentProcessId()
        }
    }

    /// обычное окно верхнего уровня с заголовком: не рабочий стол, не панель задач, не всплывающее окно
    fn dockable(w: HWND) -> bool {
        // SAFETY: только чтение свойств окна
        unsafe {
            if w.is_invalid() || !IsWindow(Some(w)).as_bool() || !IsWindowVisible(w).as_bool() || own_process(w) {
                return false;
            }
            if GetAncestor(w, GA_ROOT) != w {
                return false;
            }
            let style = GetWindowLongPtrW(w, GWL_STYLE) as u32;
            let ex = GetWindowLongPtrW(w, GWL_EXSTYLE) as u32;
            if style & WS_CAPTION.0 != WS_CAPTION.0 || ex & WS_EX_TOOLWINDOW.0 != 0 || style & WS_CHILD.0 != 0 {
                return false;
            }
            let mut cloaked = 0u32;
            let _ = DwmGetWindowAttribute(w, DWMWA_CLOAKED, &mut cloaked as *mut _ as _, 4);
            cloaked == 0
        }
    }

    fn wrect(w: HWND) -> Option<(i32, i32, i32, i32)> {
        let mut r = RECT::default();
        // SAFETY: r — наш буфер
        unsafe { GetWindowRect(w, &mut r).ok()? };
        Some((r.left, r.top, r.right - r.left, r.bottom - r.top))
    }
    /// видимая рамка (без невидимых краёв для растягивания в Windows 10/11)
    fn frame(w: HWND) -> Option<(i32, i32, i32, i32)> {
        let mut r = RECT::default();
        // SAFETY: r — наш буфер нужного размера
        let ok = unsafe { DwmGetWindowAttribute(w, DWMWA_EXTENDED_FRAME_BOUNDS, &mut r as *mut _ as _, std::mem::size_of::<RECT>() as u32) };
        if ok.is_ok() && r.right > r.left {
            Some((r.left, r.top, r.right - r.left, r.bottom - r.top))
        } else {
            wrect(w)
        }
    }
    /// левый верхний угол клиентской области главного окна и масштаб (пикселей экрана на CSS-пиксель)
    fn origin(main: HWND) -> Option<(i32, i32, f64, i32, i32)> {
        let mut p = POINT::default();
        let mut c = RECT::default();
        // SAFETY: буферы наши; окно проверено вызывающим
        unsafe {
            if !ClientToScreen(main, &mut p).as_bool() {
                return None;
            }
            GetClientRect(main, &mut c).ok()?;
            let dpi = GetDpiForWindow(main);
            Some((p.x, p.y, if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 }, c.right, c.bottom))
        }
    }

    fn exe_of(w: HWND) -> String {
        let mut pid = 0u32;
        // SAFETY: процесс открывается только на чтение имени и сразу закрывается
        unsafe {
            GetWindowThreadProcessId(w, Some(&mut pid));
            let Ok(p) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return String::new() };
            let mut buf = [0u16; 520];
            let mut n = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(p, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut n).is_ok();
            let _ = CloseHandle(p);
            if !ok {
                return String::new();
            }
            let full = String::from_utf16_lossy(&buf[..n as usize]);
            full.rsplit(['\\', '/']).next().unwrap_or("").to_ascii_lowercase()
        }
    }
    fn title_of(w: HWND) -> String {
        let mut buf = [0u16; 256];
        // SAFETY: буфер наш, длина передана
        let n = unsafe { GetWindowTextW(w, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    pub fn attach(hwnd: i64, zone: &'static str) -> Result<Info, String> {
        let w = h(hwnd as isize);
        if !dockable(w) {
            return Err("это окно прилепить нельзя".into());
        }
        let k = { let m = st().main; origin(h(m)).map(|o| o.2).unwrap_or(1.0) };
        let (fw, fh) = frame(w).map(|f| (f.2 as f64 / k, f.3 as f64 / k)).unwrap_or((0.0, 0.0));
        let info = Info { hwnd, zone: zone.into(), title: title_of(w), exe: exe_of(w), w: fw, h: fh };
        {
            let mut s = st();
            if !s.on {
                return Err("выключено в настройках".into());
            }
            // в зоне одно окно: прежнее отпускается; это же окно из другой зоны — переезжает
            s.docked.retain(|d| d.zone != zone && d.hwnd != hwnd as isize);
            s.docked.push(Docked { hwnd: hwnd as isize, zone, rel: None, title: info.title.clone(), exe: info.exe.clone() });
        }
        // развёрнутое на весь экран или свёрнутое окно сначала возвращается в обычный вид — иначе размер не применится
        // SAFETY: асинхронно, зависшая программа нас не задержит
        unsafe {
            if IsZoomed(w).as_bool() || IsIconic(w).as_bool() {
                let _ = ShowWindowAsync(w, SW_RESTORE);
            }
        }
        Ok(info)
    }

    pub fn detach(hwnd: i64) {
        st().docked.retain(|d| d.hwnd != hwnd as isize);
    }

    pub fn list() -> Vec<Info> {
        st().docked.iter().map(|d| Info { hwnd: d.hwnd as i64, zone: d.zone.into(), title: d.title.clone(), exe: d.exe.clone(), w: 0.0, h: 0.0 }).collect()
    }

    pub fn layout(rects: Vec<(&'static str, Rect)>) {
        st().rects = rects;
        apply_all();
    }

    /// поставить все прилепленные окна по раскладке
    pub fn apply_all() {
        let (main, plan) = {
            let mut s = st();
            if !s.on || s.main == 0 || s.docked.is_empty() || s.main_moving {
                return;
            }
            let main = h(s.main);
            // SAFETY: только чтение состояния нашего окна
            if unsafe { IsIconic(main).as_bool() || !IsWindowVisible(main).as_bool() } {
                return;
            }
            let Some((ox, oy, k, cw, ch)) = origin(main) else { return };
            let rects = s.rects.clone();
            let mut plan = Vec::new();
            for d in s.docked.iter_mut() {
                let Some((_, r)) = rects.iter().find(|(z, _)| *z == d.zone) else { continue };
                // не шире и не выше самого окна
                let x = (r.x * k).round() as i32;
                let y = (r.y * k).round() as i32;
                let ww = ((r.w * k).round() as i32).min(cw - x).max(40);
                let hh = ((r.h * k).round() as i32).min(ch - y).max(40);
                d.rel = Some((x, y, ww, hh));
                plan.push((d.hwnd, ox + x, oy + y, ww, hh));
            }
            (main, plan)
        };
        let _ = main;
        for (w, x, y, ww, hh) in plan {
            place(h(w), x, y, ww, hh);
        }
        raise_all();
    }

    /// видимая рамка окна → в (x, y, w, h); невидимые края Windows 10/11 добавляются, чтобы окно встало ровно.
    /// Только место и размер (без ожидания): порядок окон меняет raise_all
    fn place(w: HWND, x: i32, y: i32, ww: i32, hh: i32) {
        let (Some(wr), Some(fr)) = (wrect(w), frame(w)) else { return };
        let (l, t) = (fr.0 - wr.0, fr.1 - wr.1);
        let (r, b) = ((wr.0 + wr.2) - (fr.0 + fr.2), (wr.1 + wr.3) - (fr.1 + fr.3));
        // SAFETY: SWP_ASYNCWINDOWPOS — не ждём ответа чужой программы
        unsafe {
            let _ = SetWindowPos(
                w,
                None,
                x - l,
                y - t,
                ww + l + r,
                hh + t + b,
                SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS | SWP_NOOWNERZORDER | SWP_NOZORDER,
            );
        }
    }

    /// поднять прилепленные над главным окном, когда приложение на переднем плане. Обычное «наверх» (HWND_TOP) для окна
    /// чужой программы Windows не выполняет, а опускать под них своё окно нельзя: если подъём не удался, наше окно
    /// уходило под всё остальное. Поэтому — на мгновение «поверх всех» и сразу обратно: окно встаёт наверх обычных
    /// окон (своё «поверх всех» у окна — не трогаем). В своём потоке (синхронный вызов может подождать зависшую
    /// программу), не больше одного потока за раз; через 30 и ещё через 150 мс — щелчок сначала делает наше окно
    /// активным, а наверх Windows ставит его чуть позже.
    fn raise_all() {
        use std::sync::atomic::{AtomicBool, Ordering};
        static BUSY: AtomicBool = AtomicBool::new(false);
        let (main, ws): (isize, Vec<isize>) = { let s = st(); (s.main, s.docked.iter().map(|d| d.hwnd).collect()) };
        // SAFETY: только чтение
        if ws.is_empty() || main == 0 || unsafe { GetForegroundWindow() }.0 as isize != main {
            return;
        }
        let ws: Vec<isize> = ws.into_iter().filter(|&w| unsafe { IsWindowVisible(h(w)).as_bool() && !IsIconic(h(w)).as_bool() }).collect();
        if ws.is_empty() {
            return;
        }
        if BUSY.swap(true, Ordering::SeqCst) {
            return;
        }
        std::thread::spawn(move || {
            let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER;
            for delay in [30u64, 150] {
                std::thread::sleep(std::time::Duration::from_millis(delay));
                // SAFETY: только чтение; приложение ушло с переднего плана — ничего не трогаем
                if unsafe { GetForegroundWindow() }.0 as isize != main {
                    break;
                }
                // SAFETY: порядок окон без активации; поток свой — зависшая программа не держит хук
                unsafe {
                    for &w in ws.iter().rev() {
                        if GetWindowLongPtrW(h(w), GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0 != 0 {
                            continue;
                        }
                        let _ = SetWindowPos(h(w), Some(HWND_TOPMOST), 0, 0, 0, 0, flags);
                        let _ = SetWindowPos(h(w), Some(HWND_NOTOPMOST), 0, 0, 0, 0, flags);
                    }
                }
            }
            BUSY.store(false, Ordering::SeqCst);
        });
    }
    fn show_all(show: bool) {
        let ws: Vec<isize> = st().docked.iter().map(|d| d.hwnd).collect();
        for w in ws {
            // SAFETY: асинхронно; свернуть или вернуть без активации
            unsafe {
                let _ = ShowWindowAsync(h(w), if show { SW_SHOWNOACTIVATE } else { SW_SHOWMINNOACTIVE });
            }
        }
        if show {
            // после разворачивания окна встают на место чуть позже — когда Windows закончит анимацию
            std::thread::spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(250));
                apply_all();
                raise_all();
            });
        }
    }

    unsafe extern "system" fn on_event(_: HWINEVENTHOOK, ev: u32, w: HWND, obj: i32, child: i32, _: u32, _: u32) {
        if obj != 0 || child != 0 || w.is_invalid() {
            return; // только сами окна (OBJID_WINDOW, CHILDID_SELF)
        }
        let id = w.0 as isize;
        let (on, main, is_docked) = {
            let s = st();
            (s.on, s.main, s.docked.iter().any(|d| d.hwnd == id))
        };
        if !on || main == 0 {
            return;
        }
        match ev {
            EV_FOREGROUND if id == main => raise_all(),
            EV_MINIMIZESTART | EV_HIDE if id == main => show_all(false),
            EV_MINIMIZEEND | EV_SHOW if id == main => show_all(true),
            // прилепленное окно вернули из свёрнутого: приложение на экране — на место; приложение свёрнуто или в трее
            // (окно забрали через Alt+Tab или панель задач) — оно теперь само по себе, место под него больше не держим
            EV_MINIMIZEEND if is_docked => {
                let m = h(main);
                if IsIconic(m).as_bool() || !IsWindowVisible(m).as_bool() {
                    st().docked.retain(|d| d.hwnd != id);
                    emit("dock-gone", json!({ "hwnd": id as i64, "released": true }));
                } else {
                    std::thread::spawn(|| {
                        std::thread::sleep(std::time::Duration::from_millis(250));
                        apply_all();
                    });
                }
            }
            EV_DESTROY if is_docked => {
                st().docked.retain(|d| d.hwnd != id);
                emit("dock-gone", json!({ "hwnd": id as i64 }));
            }
            // наше окно взяли за заголовок или край — прилепленные ждут; отпустили — сразу на новое место
            EV_MOVESIZESTART if id == main => st().main_moving = true,
            EV_MOVESIZEEND if id == main => {
                st().main_moving = false;
                apply_all();
            }
            EV_MOVESIZESTART if id != main && (is_docked || dockable(w)) => {
                if let Some(r) = frame(w) {
                    st().drag = Some(Drag { hwnd: id, start: r, last: (i32::MIN, i32::MIN, false), moved: false });
                }
            }
            EV_MOVESIZEEND => {
                let Some(d) = st().drag.take() else { return };
                if d.hwnd != id {
                    return;
                }
                let end = frame(w).unwrap_or(d.start);
                let k = origin(h(main)).map(|o| o.2).unwrap_or(1.0);
                // Windows разворачивает окно, брошенное у верхнего края, — это не растягивание и не прилипание
                let zoomed = IsZoomed(w).as_bool();
                let moved = d.moved || (end.0 - d.start.0).abs() > 2 && (end.2 - d.start.2).abs() <= 2;
                // растягивали (у прилепленного — новая ширина или высота зоны): размер сменился, а окно не тащили
                let resized = !moved && !zoomed && ((end.2 - d.start.2).abs() > 2 || (end.3 - d.start.3).abs() > 2);
                let (x, y, inside) = cursor(h(main));
                emit(
                    "dock-drag",
                    json!({ "phase": "end", "hwnd": id as i64, "docked": is_docked, "x": x, "y": y, "inside": inside, "maximized": zoomed,
                            "resized": if resized { json!({ "w": end.2 as f64 / k, "h": end.3 as f64 / k }) } else { json!(null) } }),
                );
            }
            _ => {}
        }
    }

    /// курсор в CSS-пикселях от угла клиентской области главного окна и внутри ли он
    fn cursor(main: HWND) -> (f64, f64, bool) {
        let mut p = POINT::default();
        // SAFETY: буфер наш
        if unsafe { GetCursorPos(&mut p) }.is_err() {
            return (0.0, 0.0, false);
        }
        let Some((ox, oy, k, cw, ch)) = origin(main) else { return (0.0, 0.0, false) };
        let (x, y) = (p.x - ox, p.y - oy);
        // SAFETY: только чтение состояния
        let visible = unsafe { IsWindowVisible(main).as_bool() && !IsIconic(main).as_bool() };
        (x as f64 / k, y as f64 / k, visible && x >= 0 && y >= 0 && x < cw && y < ch)
    }

    unsafe extern "system" fn on_tick(_: HWND, _: u32, _: usize, _: u32) {
        let (main, drag) = {
            let s = st();
            (s.main, s.drag.as_ref().map(|d| (d.hwnd, d.last)))
        };
        if main == 0 {
            return;
        }
        // закрытые окна — из списка (на случай, если событие закрытия не пришло)
        let gone: Vec<isize> = st().docked.iter().filter(|d| !IsWindow(Some(h(d.hwnd))).as_bool()).map(|d| d.hwnd).collect();
        if !gone.is_empty() {
            st().docked.retain(|d| !gone.contains(&d.hwnd));
            for g in gone {
                emit("dock-gone", json!({ "hwnd": g as i64 }));
            }
        }
        let Some((w, last)) = drag else { return };
        // тащат или растягивают: сдвинулось при том же размере — тащат
        if let Some(f) = frame(h(w)) {
            if let Some(d) = st().drag.as_mut() {
                if !d.moved && (f.2 - d.start.2).abs() <= 2 && (f.3 - d.start.3).abs() <= 2 && ((f.0 - d.start.0).abs() > 2 || (f.1 - d.start.1).abs() > 2) {
                    d.moved = true;
                }
            }
        }
        let (x, y, inside) = cursor(h(main));
        let key = (x.round() as i32, y.round() as i32, inside);
        if key == last {
            return;
        }
        if let Some(d) = st().drag.as_mut() {
            d.last = key;
        }
        // снаружи окна — одно сообщение «ушёл», дальше молчим
        if !inside && !last.2 && last.0 != i32::MIN {
            return;
        }
        let docked = st().docked.iter().any(|d| d.hwnd == w);
        emit("dock-drag", json!({ "phase": "move", "hwnd": w as i64, "docked": docked, "x": x, "y": y, "inside": inside }));
    }

    /// наше главное окно сдвинулось или поменяло размер — прилепленные следом, без ожидания событий Tauri
    unsafe extern "system" fn on_moved(_: HWINEVENTHOOK, _: u32, w: HWND, obj: i32, child: i32, _: u32, _: u32) {
        if obj != 0 || child != 0 {
            return;
        }
        let main = { st().main };
        if main != 0 && w.0 as isize == main {
            apply_all();
        }
    }

    pub fn find(exe: &str) -> Option<i64> {
        struct Acc<'a> {
            exe: &'a str,
            best: Option<(i64, i64)>,
        }
        unsafe extern "system" fn each(w: HWND, l: LPARAM) -> windows::core::BOOL {
            let acc = &mut *(l.0 as *mut Acc);
            if dockable(w) && !IsIconic(w).as_bool() && exe_of(w) == acc.exe {
                if let Some(r) = frame(w) {
                    let area = r.2 as i64 * r.3 as i64;
                    if acc.best.is_none_or(|b| area > b.1) {
                        acc.best = Some((w.0 as i64, area));
                    }
                }
            }
            true.into()
        }
        let mut acc = Acc { exe, best: None };
        // SAFETY: acc живёт до конца EnumWindows, обратный вызов — синхронный
        unsafe {
            let _ = EnumWindows(Some(each), LPARAM(&mut acc as *mut _ as isize));
        }
        acc.best.map(|b| b.0)
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{Info, Rect};
    use tauri::AppHandle;
    pub fn app() -> Option<&'static AppHandle> {
        None
    }
    pub fn start(_: AppHandle, _: bool) -> Result<bool, String> {
        Err("окна других программ прилепляются только в Windows".into())
    }
    pub fn attach(_: i64, _: &'static str) -> Result<Info, String> {
        Err("только в Windows".into())
    }
    pub fn detach(_: i64) {}
    pub fn list() -> Vec<Info> {
        Vec::new()
    }
    pub fn layout(_: Vec<(&'static str, Rect)>) {}
    pub fn apply_all() {}
    pub fn find(_: &str) -> Option<i64> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zones() {
        assert_eq!(zone_ok("left").unwrap(), "left");
        assert!(zone_ok("top").is_err());
        assert!(dock_find("../x".into()).is_none());
    }
}
