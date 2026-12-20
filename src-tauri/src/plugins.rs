//! Плагины: дополнения к приложению из файла .wplug или из библиотеки (репозиторий Whisper-Music/whisper-plugins).
//!
//! Плагин — это страничка (HTML, JS, CSS, картинки) и plugin.json. Он работает только в песочнице: в iframe
//! с `sandbox="allow-scripts"` (без allow-same-origin — у него «пустое» происхождение, ни localStorage, ни IndexedDB,
//! ни доступа к окну приложения), а его файлы отдаёт протокол wplug с жёсткой CSP: ни сети (connect-src 'none'),
//! ни чужих скриптов, ни вложенных окон. Код приложения (app/plugins.js) говорит с ним только сообщениями и делает
//! лишь то, что разрешено в plugin.json и одобрено человеком при установке. Своего Rust-кода у плагина нет.
//!
//! Здесь: проверка и установка (файлы приходят из интерфейса уже распакованными — разбор zip в JS, как у тем;
//! здесь всё проверяется заново), список plugins.json, включение, удаление, протокол wplug и библиотека.
//! Хранение: <app_data_dir>/plugins/<id>/… и <app_data_dir>/plugins/plugins.json.

use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_http::reqwest::{redirect, Client};

const MB: usize = 1024 * 1024;
const MAX_FILES: usize = 200;
const MAX_FILE: usize = 10 * MB;
const MAX_TOTAL: usize = 30 * MB;
const MAX_PLUGINS: usize = 50;

/// Что плагину можно. Тот же список и подписи — в src/app/plugins.js (PERMS) и в docs/PLUGINS.md репозитория плагинов.
pub const PERMISSIONS: [&str; 15] = [
    "page", "settings", "widget", "ui", "trackMenu", "player", "likes", "queue", "catalog", "playlists", "audio", "library", "cast",
    "automation", "wave",
];
/// Вкладки настроек, куда плагин может поставить свою карточку (#settingsPage, data-tab).
pub const SETTINGS_TABS: [&str; 7] = ["look", "ui", "play", "out", "app", "int", "data"];
/// Какие файлы бывают у плагина (и с каким типом их отдаёт протокол). Никаких wasm и исполняемых файлов.
const TYPES: [(&str, &str); 13] = [
    ("html", "text/html; charset=utf-8"),
    ("js", "text/javascript; charset=utf-8"),
    ("css", "text/css; charset=utf-8"),
    ("json", "application/json; charset=utf-8"),
    ("svg", "image/svg+xml"),
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("webp", "image/webp"),
    ("gif", "image/gif"),
    ("woff2", "font/woff2"),
    ("woff", "font/woff"),
    ("txt", "text/plain; charset=utf-8"),
];
/// Общий набросок для страниц плагинов (стили приложения и мост сообщений) — один на все плагины: /_sdk/…
const SDK_JS: &str = include_str!("../plugin-sdk/plugin.js");
const SDK_CSS: &str = include_str!("../plugin-sdk/plugin.css");
/// Самопроверка песочницы (perf.js → smoke): страница пробует IPC, сеть, хранилище и окно приложения и сообщает итог.
const SELFTEST_HTML: &str = include_str!("../plugin-sdk/selftest.html");
const SELFTEST_JS: &str = include_str!("../plugin-sdk/selftest.js");
/// Первый скрипт каждой страницы плагина: убирает мост Tauri и каналы WebView, которые WebView кладёт во все кадры.
const GUARD_JS: &str = include_str!("../plugin-sdk/guard.js");
const GUARD_TAG: &str = "<script src=\"/_sdk/guard.js\"></script>";

/// HTML плагина: guard.js — самым первым скриптом (после <!doctype>, чтобы страница не ушла в режим совместимости).
fn with_guard(html: &[u8]) -> Vec<u8> {
    let start = html.iter().position(|b| !b.is_ascii_whitespace() && *b != 0xEF && *b != 0xBB && *b != 0xBF).unwrap_or(0);
    let at = if html.len() >= start + 9 && html[start..start + 9].eq_ignore_ascii_case(b"<!doctype") {
        html[start..].iter().position(|&b| b == b'>').map(|p| start + p + 1).unwrap_or(0)
    } else {
        0
    };
    let mut out = Vec::with_capacity(html.len() + GUARD_TAG.len());
    out.extend_from_slice(&html[..at]);
    out.extend_from_slice(GUARD_TAG.as_bytes());
    out.extend_from_slice(&html[at..]);
    out
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PagePart {
    pub title: String,
    pub icon: String,
}

/// Карточка плагина в настройках: вкладка, заголовок и своя страница (по умолчанию — та же, что entry).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsPart {
    pub tab: String,
    pub title: String,
    pub entry: String,
}

/// Виджет: страница и размер окна (логические px, 80…600 × 40…600).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WidgetPart {
    pub entry: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub description: String,
    pub permissions: Vec<String>,
    pub entry: String,
    pub page: Option<PagePart>,
    pub settings: Option<SettingsPart>,
    /// Виджет на рабочем столе — своё окно без рамки (plugwin.rs). Показывать или нет, решает человек.
    pub widget: Option<WidgetPart>,
    /// Адреса в интернете, куда плагин просит доступ (только https и имя сайта: «https://api.example.com»).
    /// Каждый — отдельное разрешение «net:<адрес>», по умолчанию у плагинов из файла выключено. Ходит туда не сам
    /// плагин (у его страницы connect-src 'none'), а приложение за него — plugin_fetch, только к выданным адресам.
    #[serde(default)]
    pub network: Vec<String>,
    /// Программы, за которыми следит плагин с разрешением «automation» (watch.rs): до 40 имён файлов.
    /// Плагин узнаёт только про них — запущены ли и какая на переднем плане.
    #[serde(default)]
    pub watch: Vec<String>,
    /// Интернет-радио: адреса станций (http или https, имя сайта, можно с портом). Каждый — отдельное разрешение
    /// «radio:<адрес>», как сайты в network; поток принимает приложение (radio.rs), плагин звука не получает.
    #[serde(default)]
    pub radio: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    #[serde(flatten)]
    pub manifest: Manifest,
    pub enabled: bool,
    pub installed: u64,
    pub size: u64,
    /// "file" или "library" — откуда поставлен (библиотека показывает «Обновить»)
    pub source: String,
    /// Какие из запрошенных разрешений человек дал (при установке или потом — «Разрешения…» в карточке «Плагины»).
    /// Проверяет их app/plugins.js при каждом вызове. Нет поля (плагин поставлен раньше) — все запрошенные.
    #[serde(default)]
    pub granted: Option<Vec<String>>,
    /// Путь файлов плагина на протоколе wplug в этом запуске: «p-<32 hex>» (base_of). На диск не пишется: случайное
    /// на каждый запуск, поэтому один плагин не знает адреса файлов другого (serve отдаёт файлы только по нему).
    #[serde(default, skip_deserializing, skip_serializing_if = "String::is_empty")]
    pub base: String,
}

/// Случайный путь файлов плагина на этот запуск (wplug://…/p-<токен>/файл). Прямого пути «/<id>/…» нет: плагин
/// узнаёт только свой путь (адрес своей страницы), чужой ему не виден — и чужие файлы он не подгрузит.
pub fn base_of(id: &str) -> String {
    let mut m = base_map().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(t) = m.iter().find(|(_, v)| v.as_str() == id).map(|(k, _)| k.clone()) {
        return t;
    }
    let mut r = [0u8; 16];
    let _ = getrandom::fill(&mut r);
    let t = format!("p-{}", r.iter().map(|b| format!("{b:02x}")).collect::<String>());
    m.insert(t.clone(), id.to_string());
    t
}
fn base_map() -> &'static Mutex<std::collections::HashMap<String, String>> {
    static M: OnceLock<Mutex<std::collections::HashMap<String, String>>> = OnceLock::new();
    M.get_or_init(Default::default)
}
fn with_base(mut p: Installed) -> Installed {
    p.base = base_of(&p.manifest.id);
    p
}

/// Только запрошенные плагином разрешения, без повторов, в порядке plugin.json.
fn grant_of(m: &Manifest, want: &[String]) -> Vec<String> {
    m.permissions.iter().cloned()
        .chain(m.network.iter().map(|o| format!("net:{o}")))
        .chain(m.radio.iter().map(|o| format!("radio:{o}")))
        .filter(|p| want.contains(p)).collect()
}

/// Адрес сайта для разрешения «Сеть»: только https, только имя (не IP, не localhost и не локальная сеть), без логина,
/// без порта (кроме 443) и без пути → «https://имя». Что угодно другое — None.
pub fn net_origin(raw: &str) -> Option<String> {
    use tauri_plugin_http::reqwest::Url;
    let u = Url::parse(raw.trim()).ok()?;
    if u.scheme() != "https" || !u.username().is_empty() || u.password().is_some() || u.port().is_some_and(|p| p != 443) {
        return None;
    }
    // только имя сайта: IP-адреса (и IPv6 в скобках) — нет
    let host = u.host_str()?.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if host.parse::<std::net::IpAddr>().is_ok() || host.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    let local = host == "localhost" || [".localhost", ".local", ".lan", ".internal", ".home.arpa"].iter().any(|s| host.ends_with(s));
    if local || !host.contains('.') || host.len() > 200 {
        return None;
    }
    Some(format!("https://{host}"))
}

/// Адрес радиостанции для разрешения «Радио»: http или https, только имя сайта (не IP и не локальная сеть),
/// порт можно (у радио часто :8000). Ответ — «схема://имя[:порт]».
pub fn radio_origin(raw: &str) -> Option<String> {
    use tauri_plugin_http::reqwest::Url;
    let u = Url::parse(raw.trim()).ok()?;
    if !matches!(u.scheme(), "http" | "https") || !u.username().is_empty() || u.password().is_some() {
        return None;
    }
    let host = u.host_str()?.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if host.parse::<std::net::IpAddr>().is_ok() || host.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    let local = host == "localhost" || [".localhost", ".local", ".lan", ".internal", ".home.arpa"].iter().any(|s| host.ends_with(s));
    if local || !host.contains('.') || host.len() > 200 {
        return None;
    }
    Some(match u.port() {
        Some(p) => format!("{}://{host}:{p}", u.scheme()),
        None => format!("{}://{host}", u.scheme()),
    })
}

#[derive(Deserialize)]
pub struct InFile {
    pub name: String,
    /// содержимое base64 (файлы плагина небольшие; общий потолок — MAX_TOTAL)
    pub data: String,
}

pub(crate) fn id_ok(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 48
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// Путь файла внутри плагина: части из [A-Za-z0-9._-], не с точки (нет «..» и скрытых файлов), не глубже 4,
/// расширение — из TYPES. Возвращает тип содержимого.
fn file_type(p: &str) -> Option<&'static str> {
    if p.is_empty() || p.len() > 160 || p.starts_with('/') || p.ends_with('/') {
        return None;
    }
    let parts: Vec<&str> = p.split('/').collect();
    if parts.len() > 4 {
        return None;
    }
    for s in &parts {
        if s.is_empty() || s.starts_with('.') || !s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'_' || c == b'-') {
            return None;
        }
    }
    let ext = p.rsplit_once('.')?.1.to_ascii_lowercase();
    TYPES.iter().find(|(e, _)| *e == ext).map(|(_, t)| *t)
}

fn clean(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect::<String>().trim().to_string()
}

/// Проверка plugin.json: обязательные поля, известные разрешения, вход — существующая страница .html.
/// Выданные разрешения включённого плагина (для команд, которые плагин просит через приложение: studio_save_audio).
pub fn granted(app: &AppHandle, id: &str) -> Option<Vec<String>> {
    if !id_ok(id) {
        return None;
    }
    let p = load(&root(app).ok()?).into_iter().find(|p| p.manifest.id == id && p.enabled)?;
    p.granted
}

pub fn check_manifest(mut m: Manifest, names: &[String]) -> Result<Manifest, String> {
    if !id_ok(&m.id) {
        return Err("plugin.json: id — латиница в нижнем регистре, цифры и «-», до 48 символов".into());
    }
    m.name = clean(&m.name, 60);
    if m.name.is_empty() {
        return Err("plugin.json: нет названия (name)".into());
    }
    m.version = clean(&m.version, 20);
    m.author = clean(&m.author, 60);
    m.description = clean(&m.description, 400);
    if m.entry.is_empty() {
        m.entry = "index.html".into();
    }
    if file_type(&m.entry) != Some("text/html; charset=utf-8") || !names.iter().any(|n| *n == m.entry) {
        return Err(format!("plugin.json: страницы «{}» в плагине нет", m.entry));
    }
    let mut perms = Vec::new();
    for p in &m.permissions {
        if !PERMISSIONS.contains(&p.as_str()) {
            return Err(format!("plugin.json: неизвестное разрешение «{p}»"));
        }
        if !perms.contains(p) {
            perms.push(p.clone());
        }
    }
    m.permissions = perms;
    let mut net = Vec::new();
    for o in &m.network {
        let n = net_origin(o).ok_or_else(|| format!("plugin.json: адрес «{o}» не подходит — только https://имя-сайта (не IP и не локальная сеть)"))?;
        if !net.contains(&n) {
            net.push(n);
        }
    }
    if net.len() > 8 {
        return Err("plugin.json: больше 8 адресов в network".into());
    }
    m.network = net;
    let mut watch: Vec<String> = Vec::new();
    for w in &m.watch {
        let ok = (1..=64).contains(&w.len()) && w.bytes().all(|c| c.is_ascii_alphanumeric() || b" ._+-".contains(&c));
        if !ok {
            return Err(format!("plugin.json: «{w}» в watch — нужно имя программы (например, game.exe)"));
        }
        let w = w.to_ascii_lowercase();
        if !watch.contains(&w) {
            watch.push(w);
        }
    }
    if watch.len() > 40 {
        return Err("plugin.json: больше 40 программ в watch".into());
    }
    if !watch.is_empty() && !m.permissions.iter().any(|p| p == "automation") {
        return Err("plugin.json: watch — нужно разрешение «automation»".into());
    }
    m.watch = watch;
    let mut radio: Vec<String> = Vec::new();
    for o in &m.radio {
        let n = radio_origin(o).ok_or_else(|| format!("plugin.json: радио «{o}» не подходит — только http(s)://имя-сайта[:порт] (не IP и не локальная сеть)"))?;
        if !radio.contains(&n) {
            radio.push(n);
        }
    }
    if radio.len() > 16 {
        return Err("plugin.json: больше 16 адресов в radio".into());
    }
    m.radio = radio;
    if let Some(pg) = m.page.as_mut() {
        pg.title = clean(&pg.title, 30);
        if pg.title.is_empty() {
            pg.title = m.name.chars().take(30).collect();
        }
        if !pg.icon.is_empty() && (file_type(&pg.icon).is_none() || !names.iter().any(|n| *n == pg.icon)) {
            return Err(format!("plugin.json: значка «{}» в плагине нет", pg.icon));
        }
        if !m.permissions.iter().any(|p| p == "page") {
            return Err("plugin.json: своя страница (page) — нужно разрешение «page»".into());
        }
    }
    if let Some(st) = m.settings.as_mut() {
        if st.tab.is_empty() {
            st.tab = "int".into();
        }
        if !SETTINGS_TABS.contains(&st.tab.as_str()) {
            return Err(format!("plugin.json: вкладки настроек «{}» нет", st.tab));
        }
        st.title = clean(&st.title, 40);
        if st.title.is_empty() {
            st.title = m.name.chars().take(40).collect();
        }
        if st.entry.is_empty() {
            st.entry = m.entry.clone();
        }
        if file_type(&st.entry) != Some("text/html; charset=utf-8") || !names.iter().any(|n| *n == st.entry) {
            return Err(format!("plugin.json: страницы «{}» в плагине нет", st.entry));
        }
        if !m.permissions.iter().any(|p| p == "settings") {
            return Err("plugin.json: карточка в настройках (settings) — нужно разрешение «settings»".into());
        }
    }
    if let Some(w) = m.widget.as_mut() {
        if w.entry.is_empty() {
            w.entry = m.entry.clone();
        }
        if file_type(&w.entry) != Some("text/html; charset=utf-8") || !names.iter().any(|n| *n == w.entry) {
            return Err(format!("plugin.json: страницы «{}» в плагине нет", w.entry));
        }
        if !(80..=600).contains(&w.width) || !(40..=600).contains(&w.height) {
            return Err("plugin.json: размер виджета — ширина 80…600, высота 40…600".into());
        }
        if !m.permissions.iter().any(|p| p == "widget") {
            return Err("plugin.json: виджет (widget) — нужно разрешение «widget»".into());
        }
    }
    Ok(m)
}

pub(crate) fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugins"))
}

fn list_lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

pub(crate) fn load(dir: &Path) -> Vec<Installed> {
    std::fs::read(dir.join("plugins.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<Installed>>(&b).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|p| id_ok(&p.manifest.id))
        .map(|mut p| {
            let g = p.granted.take().unwrap_or_else(|| p.manifest.permissions.clone());
            p.granted = Some(grant_of(&p.manifest, &g));
            p
        })
        .collect()
}

fn store(dir: &Path, list: &[Installed]) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let b = serde_json::to_vec_pretty(list).map_err(|e| e.to_string())?;
    crate::download::write_atomic(&dir.join("plugins.json"), &b).map_err(|e| e.to_string())
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Распакованные файлы → проверенный список (имя, байты). Всё, что не подходит, — ошибка, а не тихий пропуск:
/// автор плагина должен знать, что его файл не попал.
pub fn check_files(files: Vec<InFile>) -> Result<(Manifest, Vec<(String, Vec<u8>)>), String> {
    use base64::Engine as _;
    if files.len() > MAX_FILES {
        return Err(format!("В плагине больше {MAX_FILES} файлов"));
    }
    let mut out: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total = 0usize;
    for f in files {
        if file_type(&f.name).is_none() && f.name != "plugin.json" {
            return Err(format!("Файл «{}» плагину не положен (допустимы html, js, css, json, картинки, шрифты)", clean(&f.name, 80)));
        }
        if out.iter().any(|(n, _)| n.eq_ignore_ascii_case(&f.name)) {
            return Err(format!("Файл «{}» в плагине дважды", f.name));
        }
        if f.data.len() > MAX_FILE / 3 * 4 + 8 {
            return Err(format!("Файл «{}» больше {} МБ", f.name, MAX_FILE / MB));
        }
        let b = base64::engine::general_purpose::STANDARD.decode(f.data.as_bytes()).map_err(|_| format!("Файл «{}» повреждён", f.name))?;
        if b.len() > MAX_FILE {
            return Err(format!("Файл «{}» больше {} МБ", f.name, MAX_FILE / MB));
        }
        total += b.len();
        if total > MAX_TOTAL {
            return Err(format!("Плагин больше {} МБ", MAX_TOTAL / MB));
        }
        out.push((f.name, b));
    }
    let man = out.iter().find(|(n, _)| n == "plugin.json").ok_or("В плагине нет plugin.json")?;
    let m: Manifest = serde_json::from_slice(&man.1).map_err(|e| format!("plugin.json: {e}"))?;
    let names: Vec<String> = out.iter().map(|(n, _)| n.clone()).collect();
    let m = check_manifest(m, &names)?;
    Ok((m, out))
}

#[tauri::command]
pub async fn plugin_list(app: AppHandle) -> Result<Vec<Installed>, String> {
    let dir = root(&app)?;
    let list = tauri::async_runtime::spawn_blocking(move || load(&dir)).await.map_err(|e| e.to_string())?;
    Ok(list.into_iter().map(with_base).collect())
}

/// Проверить плагин, не устанавливая: что он такое и что ему нужно (окно подтверждения в интерфейсе).
#[tauri::command]
pub async fn plugin_check(files: Vec<InFile>) -> Result<Manifest, String> {
    tauri::async_runtime::spawn_blocking(move || check_files(files).map(|(m, _)| m)).await.map_err(|e| e.to_string())?
}

/// Установить (или обновить — тот же id) плагин. granted — разрешения, которые человек дал в окне установки
/// (лишнее, чего плагин не просил, отбрасывается).
#[tauri::command]
pub async fn plugin_install(app: AppHandle, files: Vec<InFile>, source: String, granted: Vec<String>) -> Result<Installed, String> {
    let dir = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (m, files) = check_files(files)?;
        let _g = list_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut list = load(&dir);
        if !list.iter().any(|p| p.manifest.id == m.id) && list.len() >= MAX_PLUGINS {
            return Err(format!("Плагинов уже {MAX_PLUGINS}"));
        }
        // сначала во временную папку, потом подменой — полуустановленного плагина не бывает
        let tmp = dir.join(format!(".{}.new", m.id));
        let _ = std::fs::remove_dir_all(&tmp);
        let mut size = 0u64;
        for (n, b) in &files {
            let p = tmp.join(n);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            std::fs::write(&p, b).map_err(|e| format!("Не удалось записать плагин: {e}"))?;
            size += b.len() as u64;
        }
        let fin = dir.join(&m.id);
        let _ = std::fs::remove_dir_all(&fin);
        std::fs::rename(&tmp, &fin).map_err(|e| format!("Не удалось установить плагин: {e}"))?;
        let was = list.iter().find(|p| p.manifest.id == m.id).map(|p| p.enabled).unwrap_or(true);
        list.retain(|p| p.manifest.id != m.id);
        let src = if source == "library" { "library" } else { "file" };
        let granted = Some(grant_of(&m, &granted));
        let it = Installed { manifest: m, enabled: was, installed: now(), size, source: src.into(), granted, base: String::new() };
        list.push(it.clone());
        list.sort_by(|a, b| a.manifest.name.to_lowercase().cmp(&b.manifest.name.to_lowercase()));
        store(&dir, &list)?;
        Ok(with_base(it))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn plugin_enable(app: AppHandle, id: String, on: bool) -> Result<(), String> {
    let dir = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _g = list_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut list = load(&dir);
        let p = list.iter_mut().find(|p| p.manifest.id == id).ok_or("Такого плагина нет")?;
        p.enabled = on;
        store(&dir, &list)?;
        if !on {
            crate::plugwin::close(&app, &id);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Поменять выданные плагину разрешения (окно «Разрешения…» в карточке «Плагины»).
#[tauri::command]
pub async fn plugin_grant(app: AppHandle, id: String, granted: Vec<String>) -> Result<Installed, String> {
    let dir = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _g = list_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut list = load(&dir);
        let p = list.iter_mut().find(|p| p.manifest.id == id).ok_or("Такого плагина нет")?;
        p.granted = Some(grant_of(&p.manifest, &granted));
        let it = p.clone();
        store(&dir, &list)?;
        if !it.granted.as_ref().is_some_and(|g| g.iter().any(|x| x == "widget")) {
            crate::plugwin::close(&app, &id);
        }
        Ok(with_base(it))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn plugin_remove(app: AppHandle, id: String) -> Result<(), String> {
    if !id_ok(&id) {
        return Err("Такого плагина нет".into());
    }
    let dir = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _g = list_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut list = load(&dir);
        list.retain(|p| p.manifest.id != id);
        store(&dir, &list)?;
        crate::plugwin::close(&app, &id);
        crate::plugwin::forget(&dir, &id);
        let _ = std::fs::remove_dir_all(dir.join(&id));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- протокол wplug ----------
/// CSP страниц плагина: только свои файлы, никакой сети, никаких окон и форм; встраивать — только окну приложения.
const ORIGINS: &str = "http://wplug.localhost wplug://localhost";
/// Кто может встроить страницу плагина: только окно приложения. В отладочной сборке `tauri dev` (без devUrl) отдаёт
/// интерфейс своим сервером на http://localhost:<порт> — без него кадр плагина в dev был бы заблокирован.
#[cfg(debug_assertions)]
const ANCESTORS: &str = "http://tauri.localhost tauri://localhost http://localhost:* http://127.0.0.1:*";
#[cfg(not(debug_assertions))]
const ANCESTORS: &str = "http://tauri.localhost tauri://localhost";

fn csp() -> String {
    format!(
        "default-src 'none'; script-src {ORIGINS}; style-src {ORIGINS} 'unsafe-inline'; \
         img-src {ORIGINS} data: blob: https://*.yandex.net https://*.yandex.ru http://ymlocal.localhost ymlocal://localhost; media-src blob: data:; font-src {ORIGINS} data:; \
         connect-src 'none'; worker-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; manifest-src 'none'; \
         base-uri 'none'; form-action 'none'; frame-ancestors {ANCESTORS}"
    )
}

fn respond(status: u16, ctype: &str, body: Vec<u8>) -> tauri::http::Response<Vec<u8>> {
    // не HTML (SVG, JSON, картинки…), открытый как страница, скрипты не выполняет вовсе: иначе SVG со <script>
    // стал бы страницей плагина без guard.js
    let policy = if ctype.starts_with("text/html") { csp() } else { csp() + "; sandbox" };
    // значок плагина в боковой панели — маска CSS (mask-image), а её браузер всегда грузит по CORS: без этого заголовка
    // окно приложения (другое происхождение) значок не получает. Только картинки — страницы и скрипты так не отдаются
    let mut b = tauri::http::Response::builder();
    if ctype.starts_with("image/") {
        b = b.header("Access-Control-Allow-Origin", "*");
    }
    b.status(status)
        .header("Content-Type", ctype)
        .header("Content-Security-Policy", policy)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .body(body)
        .unwrap_or_default()
}

/// wplug://localhost/<id>/<файл> (на Windows и Android — http://wplug.localhost/…): файлы включённого плагина;
/// /_sdk/plugin.js и /_sdk/plugin.css — общий набросок. Главному окну — все включённые плагины, окну виджета
/// (`only` — его плагин, plugwin.rs) — только свои файлы; остальным окнам — ничего (проверка — в lib.rs).
pub fn serve(app: &AppHandle, req: &tauri::http::Request<Vec<u8>>, only: Option<&str>) -> tauri::http::Response<Vec<u8>> {
    if req.method() != tauri::http::Method::GET {
        return respond(405, "text/plain", Vec::new());
    }
    let path = req.uri().path().trim_start_matches('/');
    match path {
        "_sdk/plugin.js" => return respond(200, "text/javascript; charset=utf-8", SDK_JS.as_bytes().to_vec()),
        "_sdk/plugin.css" => return respond(200, "text/css; charset=utf-8", SDK_CSS.as_bytes().to_vec()),
        "_sdk/guard.js" => return respond(200, "text/javascript; charset=utf-8", GUARD_JS.as_bytes().to_vec()),
        "_sdk/selftest.html" => return respond(200, "text/html; charset=utf-8", with_guard(SELFTEST_HTML.as_bytes())),
        "_sdk/selftest-raw.html" => return respond(200, "text/html; charset=utf-8", SELFTEST_HTML.as_bytes().to_vec()),
        "_sdk/selftest.js" => return respond(200, "text/javascript; charset=utf-8", SELFTEST_JS.as_bytes().to_vec()),
        _ => {}
    }
    // файлы — только по случайному пути плагина этого запуска (base_of): «/<id>/…» больше не открывается
    let Some((tok, file)) = path.split_once('/') else { return respond(404, "text/plain", Vec::new()) };
    let Some(id) = base_map().lock().unwrap_or_else(|e| e.into_inner()).get(tok).cloned() else {
        return respond(404, "text/plain", Vec::new());
    };
    let id = id.as_str();
    if only.is_some_and(|o| o != id) {
        return respond(403, "text/plain", Vec::new());
    }
    let Some(ctype) = file_type(file).filter(|_| id_ok(id)) else { return respond(404, "text/plain", Vec::new()) };
    let Ok(dir) = root(app) else { return respond(500, "text/plain", Vec::new()) };
    if !load(&dir).iter().any(|p| p.manifest.id == id && p.enabled) {
        return respond(403, "text/plain", Vec::new());
    }
    match std::fs::read(dir.join(id).join(file)) {
        Ok(b) if ctype.starts_with("text/html") => respond(200, ctype, with_guard(&b)),
        Ok(b) => respond(200, ctype, b),
        Err(_) => respond(404, "text/plain", Vec::new()),
    }
}

// ---------- библиотека плагинов (репозиторий Whisper-Music/whisper-plugins) ----------
const HOST: &str = "raw.githubusercontent.com";
const BASE: &str = "https://raw.githubusercontent.com/Whisper-Music/whisper-plugins/main/";

fn client() -> &'static Client {
    static C: OnceLock<Client> = OnceLock::new();
    C.get_or_init(|| {
        Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(120))
            .redirect(redirect::Policy::custom(|a| {
                if a.previous().len() < 3 && a.url().scheme() == "https" && a.url().host_str() == Some(HOST) {
                    a.follow()
                } else {
                    a.error("перенаправление за пределы репозитория плагинов")
                }
            }))
            .user_agent(concat!("yandex-desktop/", env!("CARGO_PKG_VERSION"), " (plugin library)"))
            .build()
            .expect("не удалось создать HTTP-клиент библиотеки плагинов")
    })
}

/// Разрешённые файлы библиотеки: index.json, dist/<id>.wplug, previews/<id>.<png|jpg|webp>.
fn lib_limit(path: &str) -> Option<usize> {
    if path == "index.json" {
        return Some(MB);
    }
    if let Some(n) = path.strip_prefix("dist/").and_then(|r| r.strip_suffix(".wplug")) {
        return id_ok(n).then_some(MAX_TOTAL);
    }
    let (n, ext) = path.strip_prefix("previews/")?.rsplit_once('.')?;
    (id_ok(n) && matches!(ext, "png" | "jpg" | "webp")).then_some(2 * MB)
}

#[tauri::command]
pub async fn pluginlib_fetch(path: String) -> Result<tauri::ipc::Response, String> {
    let max = lib_limit(&path).ok_or("Такого файла в библиотеке плагинов быть не может")?;
    let mut resp = client().get(format!("{BASE}{path}")).send().await.map_err(|e| format!("Библиотека плагинов недоступна: {e}"))?;
    match resp.status().as_u16() {
        200 => {}
        404 => return Err("В библиотеке нет такого файла".into()),
        s => return Err(format!("Библиотека плагинов: HTTP {s}")),
    }
    if resp.content_length().is_some_and(|n| n > max as u64) {
        return Err("Файл в библиотеке слишком большой".into());
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if buf.len() + chunk.len() > max {
            return Err("Файл в библиотеке слишком большой".into());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(tauri::ipc::Response::new(buf))
}

// ---------- сеть плагина: запрос к выданному адресу ----------
// Страница плагина в сеть сама не ходит (connect-src 'none'), за неё ходит приложение — только к адресам, которые
// человек выдал (разрешение «net:<адрес>»): без cookies, без переходов на другие сайты, с потолками на размер и время.
// Тело запроса и ответа — как есть (байты). Ответ: [4 байта длина][JSON: status, headers][тело].
// Обычный запрос (net.fetch) — небольшой: до 4 МБ туда, 16 МБ обратно, 60 с, два сразу. Большая передача (net.transfer,
// заголовок x-plug-large) — звук для нейросети и т. п.: до 200 / 300 МБ и 15 минут, по одной; её интерфейс делает
// только после окна «Отправить … на сайт?» (app/plugins.js → askTransfer).
// Адрес — только публичный: распознаватель netguard.rs отказывает, если имя ведёт в локальную сеть (DNS-подмена).
const NET_MAX_UP: usize = 4 * MB;
const NET_MAX_DOWN: usize = 16 * MB;
const NET_TIMEOUT: u64 = 60;
const BIG_MAX_UP: usize = 200 * MB;
const BIG_MAX_DOWN: usize = 300 * MB;
const BIG_TIMEOUT: u64 = 15 * 60;

fn net_busy() -> &'static Mutex<std::collections::HashMap<String, usize>> {
    static B: OnceLock<Mutex<std::collections::HashMap<String, usize>>> = OnceLock::new();
    B.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}
struct NetSlot(String);
impl Drop for NetSlot {
    fn drop(&mut self) {
        if let Some(n) = net_busy().lock().unwrap_or_else(|e| e.into_inner()).get_mut(&self.0) {
            *n = n.saturating_sub(1);
        }
    }
}

/// Заголовок, который плагину нельзя задать: адрес, происхождение, cookies, соединение, служебное браузера.
fn header_ok(name: &str, value: &str) -> bool {
    let n = name.to_ascii_lowercase();
    let bad = ["host", "cookie", "cookie2", "origin", "referer", "connection", "content-length", "transfer-encoding", "te", "trailer",
        "upgrade", "keep-alive", "expect", "via", "forwarded", "proxy-authorization", "proxy-connection", "dnt", "user-agent"];
    !n.is_empty() && n.len() <= 64 && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !bad.contains(&n.as_str()) && !n.starts_with("sec-") && !n.starts_with("proxy-") && !n.starts_with("x-forwarded")
        && value.len() <= 8192 && !value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
}

#[tauri::command]
pub async fn plugin_fetch(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    use tauri_plugin_http::reqwest::{Method, Proxy, Url};
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(crate::theme::pct_decode).unwrap_or_default();
    let (id, url, method) = (header("x-plug-id"), header("x-plug-url"), header("x-plug-method").to_ascii_uppercase());
    let big = header("x-plug-large") == "1";
    let (max_up, max_down, timeout) = if big { (BIG_MAX_UP, BIG_MAX_DOWN, BIG_TIMEOUT) } else { (NET_MAX_UP, NET_MAX_DOWN, NET_TIMEOUT) };
    let extra: std::collections::BTreeMap<String, String> = serde_json::from_str(&header("x-plug-headers")).unwrap_or_default();
    let body = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        _ => Vec::new(),
    };
    if !id_ok(&id) {
        return Err("Такого плагина нет".into());
    }
    if body.len() > max_up {
        return Err(format!("Слишком большой запрос (больше {} МБ){}", max_up / MB, if big { "" } else { " — для больших файлов есть net.transfer" }));
    }
    let target = Url::parse(&url).map_err(|_| "Неверный адрес".to_string())?;
    let origin = net_origin(&url).ok_or("Адрес не подходит: только https и имя сайта")?;
    // выдано ли: проверяется здесь ещё раз, по plugins.json (интерфейс уже проверил, но решает список на диске)
    let dir = root(&app)?;
    let allowed: Vec<String> = {
        let list = tauri::async_runtime::spawn_blocking(move || load(&dir)).await.map_err(|e| e.to_string())?;
        let p = list.into_iter().find(|p| p.manifest.id == id && p.enabled).ok_or("Плагин выключен")?;
        p.granted.unwrap_or_default().into_iter().filter_map(|g| g.strip_prefix("net:").map(str::to_string)).collect()
    };
    if !allowed.contains(&origin) {
        return Err(format!("Плагину не разрешён доступ к {origin}"));
    }
    let method = match method.as_str() {
        "" | "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        "HEAD" => Method::HEAD,
        _ => return Err("Такой метод запроса не поддерживается".into()),
    };
    let slot_key = {
        let mut b = net_busy().lock().unwrap_or_else(|e| e.into_inner());
        // обычных — два сразу, больших — по одной (свой счётчик «id#big»)
        let key = if big { format!("{id}#big") } else { id.clone() };
        let n = b.entry(key.clone()).or_insert(0);
        if *n >= if big { 1 } else { 2 } {
            return Err("Слишком много запросов сразу".into());
        }
        *n += 1;
        drop(b);
        key
    };
    let _slot = NetSlot(slot_key);
    let first = origin.clone();
    let proxy = tauri::async_runtime::spawn_blocking(move || crate::proxy::for_url(&first)).await.unwrap_or(None);
    let hops = allowed.clone();
    let dns = crate::netguard::guard(target.host_str().unwrap_or(""), proxy.as_deref()).await?;
    let mut cb = Client::builder()
        .dns_resolver(dns)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(timeout))
        // переход — только на тот же выданный сайт (и только https): плагин не уводит запрос туда, куда ему не разрешено
        .redirect(redirect::Policy::custom(move |a| {
            let ok = a.previous().len() < 5 && net_origin(a.url().as_str()).is_some_and(|o| hops.contains(&o));
            if ok { a.follow() } else { a.error("переход на другой сайт") }
        }))
        .user_agent(concat!("WhisperPlugin/", env!("CARGO_PKG_VERSION")));
    if let Some(p) = proxy.as_deref() {
        cb = cb.proxy(Proxy::all(p).map_err(|e| format!("прокси {p} не подошёл: {e}"))?);
    }
    let client = cb.build().map_err(|e| e.to_string())?;
    let mut rq = client.request(method, target);
    for (k, v) in extra.iter().take(32) {
        if !header_ok(k, v) {
            return Err(format!("Заголовок «{k}» задать нельзя"));
        }
        rq = rq.header(k.as_str(), v.as_str());
    }
    if !body.is_empty() {
        rq = rq.body(body);
    }
    let mut resp = rq.send().await.map_err(|e| format!("Сайт не отвечает: {}", crate::netguard::why(&e)))?;
    if resp.content_length().is_some_and(|n| n > max_down as u64) {
        return Err(format!("Ответ слишком большой (больше {} МБ)", max_down / MB));
    }
    let status = resp.status().as_u16();
    let headers: serde_json::Map<String, serde_json::Value> = resp
        .headers()
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "set-cookie" | "set-cookie2"))
        .take(48)
        .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.as_str().to_string(), serde_json::Value::String(v.chars().take(2048).collect()))))
        .collect();
    let mut out = Vec::new();
    while let Some(c) = resp.chunk().await.map_err(|e| format!("Ответ оборвался: {e}"))? {
        if out.len() + c.len() > max_down {
            return Err(format!("Ответ слишком большой (больше {} МБ)", max_down / MB));
        }
        out.extend_from_slice(&c);
    }
    let meta = serde_json::to_vec(&serde_json::json!({ "status": status, "headers": headers })).map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity(4 + meta.len() + out.len());
    buf.extend_from_slice(&(meta.len() as u32).to_le_bytes());
    buf.extend_from_slice(&meta);
    buf.extend_from_slice(&out);
    Ok(tauri::ipc::Response::new(buf))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names() {
        for ok in ["index.html", "main.js", "img/icon.svg", "a/b/c/d.png", "style-2.css", "Font_1.woff2"] {
            assert!(file_type(ok).is_some(), "{ok}");
        }
        for bad in [
            "", "/index.html", "../x.js", "a/../b.js", ".hidden.js", "a/.b/c.js", "x.exe", "x.wasm", "x.html/",
            "a/b/c/d/e.js", "a//b.js", "a\\b.js", "a b.js", "x.JS.exe", "плагин.js", "x.js?y", "noext",
        ] {
            assert!(file_type(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn manifest() {
        let names = vec!["index.html".to_string(), "icon.svg".to_string()];
        let m = Manifest { id: "studio".into(), name: "Студия".into(), permissions: vec!["page".into(), "audio".into()], page: Some(PagePart { title: "".into(), icon: "icon.svg".into() }), ..Default::default() };
        let m = check_manifest(m, &names).unwrap();
        assert_eq!(m.entry, "index.html");
        assert_eq!(m.page.unwrap().title, "Студия");
        let bad_perm = Manifest { id: "x".into(), name: "X".into(), permissions: vec!["fs".into()], ..Default::default() };
        assert!(check_manifest(bad_perm, &names).is_err());
        let no_page_perm = Manifest { id: "x".into(), name: "X".into(), page: Some(PagePart::default()), ..Default::default() };
        assert!(check_manifest(no_page_perm, &names).is_err());
        let card = Manifest { id: "tv".into(), name: "Телевизор".into(), permissions: vec!["settings".into()], settings: Some(SettingsPart::default()), ..Default::default() };
        let st = check_manifest(card, &names).unwrap().settings.unwrap();
        assert_eq!((st.tab.as_str(), st.title.as_str(), st.entry.as_str()), ("int", "Телевизор", "index.html"));
        let bad_tab = Manifest { id: "x".into(), name: "X".into(), permissions: vec!["settings".into()], settings: Some(SettingsPart { tab: "zzz".into(), ..Default::default() }), ..Default::default() };
        assert!(check_manifest(bad_tab, &names).is_err());
        let no_set_perm = Manifest { id: "x".into(), name: "X".into(), settings: Some(SettingsPart::default()), ..Default::default() };
        assert!(check_manifest(no_set_perm, &names).is_err());
        let bad_id = Manifest { id: "X Y".into(), name: "X".into(), ..Default::default() };
        assert!(check_manifest(bad_id, &names).is_err());
        let no_entry = Manifest { id: "x".into(), name: "X".into(), entry: "main.html".into(), ..Default::default() };
        assert!(check_manifest(no_entry, &names).is_err());
    }

    #[test]
    fn guard_first() {
        let g = |s: &str| String::from_utf8(with_guard(s.as_bytes())).unwrap();
        assert_eq!(g("<!doctype html><p>x"), format!("<!doctype html>{GUARD_TAG}<p>x"));
        assert_eq!(g("\n<!DOCTYPE html>\n<script src=a.js>"), format!("\n<!DOCTYPE html>{GUARD_TAG}\n<script src=a.js>"));
        assert_eq!(g("<script src=a.js>"), format!("{GUARD_TAG}<script src=a.js>"));
    }

    #[test]
    fn net_origins() {
        assert_eq!(net_origin("https://API.Example.com/v1/x?y").as_deref(), Some("https://api.example.com"));
        assert_eq!(net_origin("https://api.example.com:443").as_deref(), Some("https://api.example.com"));
        for bad in ["http://api.example.com", "https://127.0.0.1", "https://[::1]", "https://localhost", "https://nas.local",
            "https://a.localhost", "https://user:pw@example.com", "https://example.com:8443", "https://intranet", "ftp://example.com"] {
            assert!(net_origin(bad).is_none(), "{bad}");
        }
        let m = Manifest { permissions: vec!["page".into()], network: vec!["https://api.example.com".into()], ..Default::default() };
        let want: Vec<String> = vec!["net:https://api.example.com".into(), "net:https://evil.com".into(), "page".into()];
        assert_eq!(grant_of(&m, &want), vec!["page".to_string(), "net:https://api.example.com".to_string()]);
        assert!(header_ok("Authorization", "Bearer x") && header_ok("Content-Type", "audio/wav"));
        assert!(!header_ok("Cookie", "a=b") && !header_ok("Host", "x") && !header_ok("X-A", "a\r\nb") && !header_ok("Sec-Fetch-Mode", "x"));
    }

    #[test]
    fn radio_origins() {
        assert_eq!(radio_origin("http://Stream.Example.com:8000/live.mp3").as_deref(), Some("http://stream.example.com:8000"));
        assert_eq!(radio_origin("https://icecast.example.org/fip.mp3").as_deref(), Some("https://icecast.example.org"));
        for bad in ["http://127.0.0.1:8000/a", "http://radio.local/a", "ftp://example.com", "http://user:pw@example.com", "http://intranet:8000"] {
            assert!(radio_origin(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn grants() {
        let m = Manifest { permissions: vec!["page".into(), "audio".into(), "library".into()], ..Default::default() };
        let want: Vec<String> = vec!["library".into(), "fs".into(), "page".into()];
        assert_eq!(grant_of(&m, &want), vec!["page".to_string(), "library".to_string()]);
    }

    #[test]
    fn library_paths() {
        assert_eq!(lib_limit("index.json"), Some(MB));
        assert_eq!(lib_limit("dist/studio.wplug"), Some(MAX_TOTAL));
        assert_eq!(lib_limit("previews/studio.png"), Some(2 * MB));
        for bad in ["", "dist/../index.json", "dist/Studio.wplug", "dist/a/b.wplug", "previews/x.svg", "README.md", "https://evil/x", "dist/x.zip"] {
            assert_eq!(lib_limit(bad), None, "{bad}");
        }
    }
}
