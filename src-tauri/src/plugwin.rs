// Виджеты плагинов на рабочем столе: у плагина с разрешением «widget» своё маленькое окно без рамки, под остальными
// окнами, без значка на панели задач. Показывать ли его, решает человек (выключатель в карточке «Плагины»), а не плагин.
// * Окно — наша страница plugwidget.html: в ней песочница плагина (тот же iframe sandbox="allow-scripts", тот же
//   протокол wplug со своей CSP — но отдаёт он этому окну только файлы его плагина, lib.rs → plugins::serve(only)).
// * Своего API у окна нет: сообщения плагина оно передаёт главному окну (plugw_up → событие «plugw-up» с id,
//   который Rust берёт из метки окна, — подделать чужой плагин страница не может), ответы и события идут обратно
//   (plugw_down → «plugw-down»). Разрешения проверяет app/plugins.js, как у страниц и карточек.
// * Плагин окном не управляет: ни места, ни размера (размер — из plugin.json, 80…600), ни «поверх всех», ни новых
//   окон. Перетаскивает и закрывает человек — полоска сверху (её рисует plugwidget.html, плагину она не видна).
//   Место запоминается (plugins/widgets.json); если монитора больше нет — окно встаёт в угол основного.
// * Главное окно в трее может быть заморожено (power.rs): сообщение от виджета его будит, потом оно засыпает само.
// * Виден всегда, когда виден рабочий стол: в Windows владелец окна — сам рабочий стол (Progman), поэтому «Свернуть
//   всё» (Win+D) и «Показать рабочий стол» его не прячут; в Linux окно на всех рабочих столах.
// * Перезапустился Проводник (Progman пересоздан) — окно уходит вместе со старым рабочим столом: главное окно
//   получает «plugw-lost» и через пару секунд открывает виджет заново.
// Windows и Linux X11 — окно действительно «под всеми»; в Wayland место и слой окна выбирает оконный менеджер.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
#[cfg(desktop)]
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
#[cfg(desktop)]
use tauri::{PhysicalPosition, WebviewUrl, WebviewWindowBuilder};

const PREFIX: &str = "plugw-";
/// Полоска для перетаскивания над страницей плагина (логические px) — рисует plugwidget.css.
#[cfg(desktop)]
const BAR: f64 = 18.0;
/// Сколько виджетов может быть открыто сразу (у одного плагина — один).
#[cfg(desktop)]
const MAX_OPEN: usize = 8;

/// id плагина по метке окна виджета («plugw-<id>»); у других окон — None.
pub fn plugin_of(label: &str) -> Option<&str> {
    label.strip_prefix(PREFIX).filter(|id| crate::plugins::id_ok(id))
}

fn file(dir: &Path) -> std::path::PathBuf {
    dir.join("widgets.json")
}

fn places(dir: &Path) -> HashMap<String, (i32, i32)> {
    std::fs::read(file(dir)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Плагин удалён — его место тоже.
pub fn forget(dir: &Path, id: &str) {
    let mut m = places(dir);
    if m.remove(id).is_some() {
        let _ = std::fs::write(file(dir), serde_json::to_vec(&m).unwrap_or_default());
    }
}

/// Виджеты, которые закрываем сами (а не пропавшие вместе с рабочим столом).
fn closing() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static S: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> = std::sync::OnceLock::new();
    S.get_or_init(Default::default)
}

/// Закрыть виджет плагина (выключили, удалили, забрали разрешение).
pub fn close(app: &AppHandle, id: &str) {
    let label = format!("{PREFIX}{id}");
    if app.get_webview_window(&label).is_some() {
        closing().lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string());
    }
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = app2.get_webview_window(&label) {
            let _ = w.destroy();
        }
    });
}

/// Включённый плагин с выданным «widget» и виджетом в plugin.json.
fn widget_of(app: &AppHandle, id: &str) -> Result<crate::plugins::Installed, String> {
    let dir = crate::plugins::root(app)?;
    let p = crate::plugins::load(&dir).into_iter().find(|p| p.manifest.id == id && p.enabled).ok_or("Плагин выключен")?;
    let granted = p.granted.clone().unwrap_or_else(|| p.manifest.permissions.clone());
    if p.manifest.widget.is_none() || !granted.iter().any(|g| g == "widget") {
        return Err("Плагину не разрешён виджет".into());
    }
    Ok(p)
}

#[cfg(desktop)]
/// Подходит ли место: окно хоть наполовину на каком-то мониторе (монитор могли отключить).
fn place_ok(app: &AppHandle, x: i32, y: i32, w: i32, h: i32) -> bool {
    app.available_monitors().unwrap_or_default().iter().any(|m| {
        let (p, s) = (m.position(), m.size());
        let ix = (x + w).min(p.x + s.width as i32) - x.max(p.x);
        let iy = (y + h).min(p.y + s.height as i32) - y.max(p.y);
        ix >= w / 2 && iy >= h / 2
    })
}

#[cfg(desktop)]
/// Место по умолчанию — правый нижний угол рабочей области того монитора, где главное окно (там человек его и
/// ищет; спрятанное в трей — последний известный), иначе основного. Каждый следующий виджет — левее.
fn default_place(app: &AppHandle, w: i32, h: i32, n: usize) -> Option<(i32, i32)> {
    let m = app
        .get_webview_window("main")
        .and_then(|m| m.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())?;
    let (wa, gap) = (m.work_area(), (16.0 * m.scale_factor()) as i32);
    let x = wa.position.x + wa.size.width as i32 - (w + gap) * (n as i32 + 1);
    let y = wa.position.y + wa.size.height as i32 - h - gap;
    Some((x.max(wa.position.x), y.max(wa.position.y)))
}

#[cfg(desktop)]
/// Запомнить место через полсекунды после последнего сдвига (Moved приходит на каждый шаг перетаскивания).
fn remember(app: &AppHandle, id: String, p: PhysicalPosition<i32>) {
    static GEN: AtomicU64 = AtomicU64::new(0);
    let gen = GEN.fetch_add(1, SeqCst) + 1;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if GEN.load(SeqCst) != gen {
            return;
        }
        let Ok(dir) = crate::plugins::root(&app) else { return };
        let mut m = places(&dir);
        m.insert(id, (p.x, p.y));
        let _ = std::fs::write(file(&dir), serde_json::to_vec(&m).unwrap_or_default());
    });
}

#[cfg(mobile)]
fn open(_: &AppHandle, _: &crate::plugins::Installed) -> Result<(), String> {
    Err("На телефоне виджетов нет".into())
}

#[cfg(desktop)]
fn open(app: &AppHandle, p: &crate::plugins::Installed) -> Result<(), String> {
    let id = p.manifest.id.clone();
    let label = format!("{PREFIX}{id}");
    if app.get_webview_window(&label).is_some() {
        return Ok(());
    }
    let open_now = app.webview_windows().keys().filter(|l| l.starts_with(PREFIX)).count();
    if open_now >= MAX_OPEN {
        return Err(format!("Виджетов на рабочем столе уже {MAX_OPEN}"));
    }
    let wp = p.manifest.widget.as_ref().ok_or("У плагина нет виджета")?;
    let (lw, lh) = (wp.width as f64, wp.height as f64 + BAR);
    let w = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("plugwidget.html".into()))
        .title(&p.manifest.name)
        .inner_size(lw, lh)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_bottom(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .build()
        .map_err(|e| format!("окно виджета не открылось: {e}"))?;
    let sc = w.scale_factor().unwrap_or(1.0);
    let (pw, ph) = ((lw * sc) as i32, (lh * sc) as i32);
    let dir = crate::plugins::root(app)?;
    let at = places(&dir).get(&id).copied().filter(|&(x, y)| place_ok(app, x, y, pw, ph)).or_else(|| default_place(app, pw, ph, open_now));
    if let Some((x, y)) = at {
        let _ = w.set_position(PhysicalPosition::new(x, y));
    }
    #[cfg(windows)]
    own_by_desktop(&w);
    let app2 = app.clone();
    w.on_window_event(move |e| match e {
        tauri::WindowEvent::Moved(p) => remember(&app2, id.clone(), *p),
        tauri::WindowEvent::Destroyed => {
            if !closing().lock().unwrap_or_else(|e| e.into_inner()).remove(&id) {
                let _ = app2.emit_to("main", "plugw-lost", json!({ "id": id }));
            }
        }
        _ => {}
    });
    let _ = w.show();
    Ok(())
}

/// Владелец окна — рабочий стол (Progman): окна, принадлежащие ему, Windows не прячет по «Свернуть всё» / Win+D
/// и держит над обоями и значками. Окно при этом остаётся обычным (прозрачность, перетаскивание — как были).
#[cfg(windows)]
fn own_by_desktop(w: &WebviewWindow) {
    use windows::core::w;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, SetWindowLongPtrW, GWLP_HWNDPARENT};
    let (Ok(h), Ok(desk)) = (w.hwnd(), unsafe { FindWindowW(w!("Progman"), None) }) else { return };
    unsafe {
        // `as _`: на 32-битной Windows SetWindowLongPtrW — это SetWindowLongW с i32, на 64-битной — isize
        SetWindowLongPtrW(HWND(h.0 as _), GWLP_HWNDPARENT, desk.0 as _);
    }
}

/// Показать или убрать виджет плагина. Только из главного окна — по выключателю в карточке «Плагины».
#[tauri::command]
pub async fn plugin_widget(app: AppHandle, window: WebviewWindow, id: String, on: bool) -> Result<(), String> {
    if window.label() != "main" || !crate::plugins::id_ok(&id) {
        return Err("Нельзя".into());
    }
    if !on {
        close(&app, &id);
        return Ok(());
    }
    let p = { let app = app.clone(); tauri::async_runtime::spawn_blocking(move || widget_of(&app, &id)).await.map_err(|e| e.to_string())?? };
    let (tx, rx) = std::sync::mpsc::channel();
    let app2 = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(open(&app2, &p));
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}

/// Окно виджета спрашивает, чью страницу показать: id и страница — по метке окна, не по адресу страницы.
#[tauri::command]
pub async fn plugw_hello(app: AppHandle, window: WebviewWindow) -> Result<Value, String> {
    let id = plugin_of(window.label()).ok_or("Это не виджет")?.to_string();
    let p = tauri::async_runtime::spawn_blocking(move || widget_of(&app, &id)).await.map_err(|e| e.to_string())??;
    let wp = p.manifest.widget.unwrap_or_default();
    Ok(json!({ "id": p.manifest.id, "name": p.manifest.name, "path": format!("{}/{}?v={}&w=widget", crate::plugins::base_of(&p.manifest.id), wp.entry, p.installed) }))
}

/// Сообщение плагина из виджета → главному окну (с id плагина по метке окна). Замороженное в трее окно будится.
#[tauri::command]
pub fn plugw_up(app: AppHandle, window: WebviewWindow, m: Value) -> Result<(), String> {
    let id = plugin_of(window.label()).ok_or("Это не виджет")?;
    if m.to_string().len() > 256 * 1024 {
        return Err("Слишком большое сообщение".into());
    }
    #[cfg(desktop)]
    crate::power::poke(&app);
    app.emit_to("main", "plugw-up", json!({ "id": id, "m": m })).map_err(|e| e.to_string())
}

/// Ответ или событие главного окна → виджету плагина.
#[tauri::command]
pub fn plugw_down(app: AppHandle, window: WebviewWindow, id: String, m: Value) -> Result<(), String> {
    if window.label() != "main" || !crate::plugins::id_ok(&id) {
        return Err("Нельзя".into());
    }
    app.emit_to(format!("{PREFIX}{id}").as_str(), "plugw-down", m).map_err(|e| e.to_string())
}

/// Человек закрыл виджет крестиком на полоске — окно закрывается, главное окно снимает выключатель.
#[tauri::command]
pub fn plugw_close(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    let id = plugin_of(window.label()).ok_or("Это не виджет")?.to_string();
    let _ = app.emit_to("main", "plugw-closed", json!({ "id": id }));
    close(&app, &id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels() {
        assert_eq!(plugin_of("plugw-studio"), Some("studio"));
        assert_eq!(plugin_of("plugw-Bad_Id"), None);
        assert_eq!(plugin_of("main"), None);
        assert_eq!(plugin_of("plugw-"), None);
    }
}
