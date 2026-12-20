//! Автоматизация для плагинов (разрешение «automation», app/plugauto.js): запущены ли программы из СПИСКА плагина,
//! какая из них на переднем плане и открыто ли что-то на весь экран (игра, фильм, презентация).
//! Полного списка процессов наружу нет: на вход — до 40 имён (eldenring.exe, cs2…), на выход — только те из них,
//! что запущены. Сам плагин команду не вызывает: её зовёт приложение для включённых плагинов с этим разрешением.
//! Windows — снимок процессов (ToolHelp), окно переднего плана и SHQueryUserNotificationState; Linux — /proc/*/comm
//! (переднего плана и полноэкранности там нет — null / false).
use serde_json::{json, Value};
use tauri::AppHandle;

/// Имя программы: латиница, цифры, пробел и . _ + - (как имя файла), до 64 символов; сравнение без регистра.
fn name_ok(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric() || b" ._+-".contains(&c))
}

#[tauri::command]
pub async fn proc_watch(names: Vec<String>) -> Result<Value, String> {
    if names.len() > 40 || !names.iter().all(|n| name_ok(n)) {
        return Err("Список программ: до 40 имён файлов".into());
    }
    let want: Vec<String> = names.iter().map(|n| n.to_ascii_lowercase()).collect();
    tauri::async_runtime::spawn_blocking(move || {
        let (running, front) = imp::scan();
        let has = |n: &str| running.iter().any(|r| r == n || r.strip_suffix(".exe") == Some(n));
        let on: Vec<&String> = want.iter().filter(|n| has(n)).collect();
        let fg = front.filter(|f| want.iter().any(|n| f == n || f.strip_suffix(".exe") == Some(n.as_str())));
        Ok(json!({ "running": on, "foreground": fg, "fullscreen": imp::fullscreen() }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Показать главное окно (действие плагина app.restore — после игры, например).
#[tauri::command]
pub fn win_show(app: AppHandle) {
    crate::show_main(&app);
}

#[cfg(windows)]
mod imp {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::UI::Shell::{SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN};
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

    /// имена запущенных программ (строчными) и имя программы окна переднего плана
    pub fn scan() -> (Vec<String>, Option<String>) {
        let mut names = Vec::new();
        let mut fg_name = None;
        // SAFETY: окно переднего плана — только номер процесса; снимок закрывается в конце, dwSize выставлен
        unsafe {
            let mut fg_pid = 0u32;
            let w = GetForegroundWindow();
            if !w.is_invalid() {
                GetWindowThreadProcessId(w, Some(&mut fg_pid));
            }
            let Ok(h) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return (names, None) };
            let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            if Process32FirstW(h, &mut e).is_ok() {
                loop {
                    let n = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                    let name = String::from_utf16_lossy(&e.szExeFile[..n]).to_ascii_lowercase();
                    if fg_pid != 0 && e.th32ProcessID == fg_pid {
                        fg_name = Some(name.clone());
                    }
                    names.push(name);
                    if Process32NextW(h, &mut e).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(h);
        }
        (names, fg_name)
    }

    /// на весь экран — игра (Direct3D), полноэкранное приложение или режим презентации
    pub fn fullscreen() -> bool {
        // SAFETY: без аргументов, только читает состояние оболочки
        match unsafe { SHQueryUserNotificationState() } {
            Ok(s) => s == QUNS_BUSY || s == QUNS_RUNNING_D3D_FULL_SCREEN || s == QUNS_PRESENTATION_MODE,
            Err(_) => false,
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn scan() -> (Vec<String>, Option<String>) {
        let mut names = Vec::new();
        if let Ok(rd) = std::fs::read_dir("/proc") {
            for e in rd.flatten() {
                let f = e.file_name();
                if !f.to_string_lossy().bytes().all(|c| c.is_ascii_digit()) {
                    continue;
                }
                if let Ok(s) = std::fs::read_to_string(e.path().join("comm")) {
                    names.push(s.trim().to_ascii_lowercase());
                }
            }
        }
        (names, None)
    }
    pub fn fullscreen() -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert!(name_ok("eldenring.exe"));
        assert!(name_ok("Counter-Strike 2"));
        assert!(!name_ok("../etc/passwd"));
        assert!(!name_ok(""));
        assert!(!name_ok("a\\b"));
    }
}
