//! Интернет-радио для плагинов (app/plugradio.js). Плагин с разрешением «radio:<адрес>» (plugin.json → "radio") просит
//! включить станцию — поток принимает приложение: Rust держит соединение и складывает звук в буфер, страница забирает
//! его кусками (radio_read, сырые байты) и играет через MediaSource. Плагин звука не получает и ничего не отправляет.
//! * Адрес проверяется здесь по plugins.json (включён ли плагин и выдан ли адрес), переходы — только на выданные адреса.
//! * Сразу играет одна станция: новая закрывает прошлую. Буфер — до 2 МБ: страница не забирает — старое выбрасывается.
//! * ICY-метаданные (что играет на станции): просим их заголовком Icy-MetaData: 1, вырезаем из потока, StreamTitle —
//!   событием «radio-meta» { id, title } главному окну.
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_http::reqwest::{redirect, Client, Proxy};

const BUF_MAX: usize = 2 * 1024 * 1024;
const READ_MAX: usize = 512 * 1024;

struct Session {
    buf: Mutex<VecDeque<u8>>,
    done: AtomicBool,
    error: Mutex<Option<String>>,
}

fn sessions() -> &'static Mutex<HashMap<u64, Arc<Session>>> {
    static S: OnceLock<Mutex<HashMap<u64, Arc<Session>>>> = OnceLock::new();
    S.get_or_init(Default::default)
}
static NEXT: AtomicU64 = AtomicU64::new(1);

/// Вырезает ICY-метаданные из потока: каждые `every` байт звука — байт длины (×16) и текст «StreamTitle='…';».
struct Icy {
    every: usize,
    left: usize,
    meta: Vec<u8>,
    meta_left: usize,
    in_len: bool,
}
impl Icy {
    fn new(every: usize) -> Self {
        Icy { every, left: every, meta: Vec::new(), meta_left: 0, in_len: false }
    }
    /// куски звука — в out; готовое название — в ответ
    fn feed(&mut self, mut data: &[u8], out: &mut Vec<u8>) -> Option<String> {
        let mut title = None;
        while !data.is_empty() {
            if self.meta_left > 0 {
                let n = self.meta_left.min(data.len());
                self.meta.extend_from_slice(&data[..n]);
                self.meta_left -= n;
                data = &data[n..];
                if self.meta_left == 0 {
                    title = stream_title(&self.meta).or(title);
                    self.meta.clear();
                    self.left = self.every;
                }
            } else if self.in_len {
                self.in_len = false;
                self.meta_left = data[0] as usize * 16;
                data = &data[1..];
                if self.meta_left == 0 {
                    self.left = self.every;
                }
            } else {
                let n = self.left.min(data.len());
                out.extend_from_slice(&data[..n]);
                self.left -= n;
                data = &data[n..];
                if self.left == 0 {
                    self.in_len = true;
                }
            }
        }
        title
    }
}
fn stream_title(meta: &[u8]) -> Option<String> {
    let s = String::from_utf8_lossy(meta);
    let start = s.find("StreamTitle='")? + 13;
    let end = s[start..].find("';").map(|e| start + e).unwrap_or(s.len());
    let t: String = s[start..end].chars().filter(|c| !c.is_control()).take(200).collect();
    Some(t.trim().to_string())
}

/// Включить станцию. Ответ: { id, mime, name } — mime для MediaSource, name — название станции из заголовка icy-name.
#[tauri::command]
pub async fn radio_open(app: AppHandle, plugin: String, url: String) -> Result<Value, String> {
    let origin = crate::plugins::radio_origin(&url).ok_or("Адрес станции не подходит")?;
    let allowed: Vec<String> = {
        let app = app.clone();
        let plugin = plugin.clone();
        tauri::async_runtime::spawn_blocking(move || crate::plugins::granted(&app, &plugin)).await.map_err(|e| e.to_string())?
            .ok_or("Плагин выключен")?
            .into_iter()
            .filter_map(|g| g.strip_prefix("radio:").map(str::to_string))
            .collect()
    };
    if !allowed.contains(&origin) {
        return Err(format!("Плагину не разрешено радио {origin}"));
    }
    radio_close_all();
    let first = origin.clone();
    let proxy = tauri::async_runtime::spawn_blocking(move || crate::proxy::for_url(&first)).await.unwrap_or(None);
    let hops = allowed.clone();
    // только публичные адреса: имя станции не должно вести в локальную сеть (netguard.rs; переходы — тоже через него)
    let host = tauri_plugin_http::reqwest::Url::parse(url.trim()).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
    let dns = crate::netguard::guard(&host, proxy.as_deref()).await?;
    let mut cb = Client::builder()
        .dns_resolver(dns)
        .connect_timeout(Duration::from_secs(15))
        .redirect(redirect::Policy::custom(move |a| {
            let ok = a.previous().len() < 5 && crate::plugins::radio_origin(a.url().as_str()).is_some_and(|o| hops.contains(&o));
            if ok { a.follow() } else { a.error("переход на другой адрес") }
        }))
        .user_agent(concat!("WhisperRadio/", env!("CARGO_PKG_VERSION")));
    if let Some(p) = proxy.as_deref() {
        cb = cb.proxy(Proxy::all(p).map_err(|e| format!("прокси {p} не подошёл: {e}"))?);
    }
    let client = cb.build().map_err(|e| e.to_string())?;
    let resp = client.get(url.trim()).header("Icy-MetaData", "1").send().await.map_err(|e| format!("станция не ответила: {}", crate::netguard::why(&e)))?;
    if !resp.status().is_success() {
        return Err(format!("станция ответила {}", resp.status().as_u16()));
    }
    let h = |k: &str| resp.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let mime = h("content-type").unwrap_or_default().split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let name: String = h("icy-name").unwrap_or_default().chars().filter(|c| !c.is_control()).take(100).collect();
    let every = h("icy-metaint").and_then(|v| v.trim().parse::<usize>().ok()).filter(|n| (1..=1 << 20).contains(n));
    let id = NEXT.fetch_add(1, SeqCst);
    let s = Arc::new(Session { buf: Mutex::new(VecDeque::new()), done: AtomicBool::new(false), error: Mutex::new(None) });
    sessions().lock().unwrap_or_else(|e| e.into_inner()).insert(id, s.clone());
    tauri::async_runtime::spawn(async move {
        let mut resp = resp;
        let mut icy = every.map(Icy::new);
        let mut out = Vec::new();
        loop {
            if s.done.load(SeqCst) {
                break;
            }
            match resp.chunk().await {
                Ok(Some(c)) => {
                    out.clear();
                    let title = match icy.as_mut() {
                        Some(i) => i.feed(&c, &mut out),
                        None => { out.extend_from_slice(&c); None }
                    };
                    {
                        let mut b = s.buf.lock().unwrap_or_else(|e| e.into_inner());
                        b.extend(out.iter());
                        let over = b.len().saturating_sub(BUF_MAX);
                        b.drain(..over);
                    }
                    if let Some(t) = title {
                        let _ = app.emit_to("main", "radio-meta", json!({ "id": id, "title": t }));
                    }
                }
                Ok(None) => { *s.error.lock().unwrap_or_else(|e| e.into_inner()) = Some("станция закончила передачу".into()); break; }
                Err(e) => { *s.error.lock().unwrap_or_else(|e| e.into_inner()) = Some(format!("поток прервался: {e}")); break; }
            }
        }
        s.done.store(true, SeqCst);
    });
    Ok(json!({ "id": id, "mime": mime, "name": name }))
}

/// Забрать накопленный звук (до 512 КБ). Пусто — ждёт до 1,5 с. Поток кончился и всё забрано — ошибка с причиной.
#[tauri::command]
pub async fn radio_read(id: u64) -> Result<tauri::ipc::Response, String> {
    let s = sessions().lock().unwrap_or_else(|e| e.into_inner()).get(&id).cloned().ok_or("станция выключена")?;
    for _ in 0..15 {
        {
            let mut b = s.buf.lock().unwrap_or_else(|e| e.into_inner());
            if !b.is_empty() {
                let n = b.len().min(READ_MAX);
                let out: Vec<u8> = b.drain(..n).collect();
                return Ok(tauri::ipc::Response::new(out));
            }
        }
        if s.done.load(SeqCst) {
            let e = s.error.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_else(|| "станция выключена".into());
            sessions().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            return Err(e);
        }
        tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_millis(100))).await.map_err(|e| e.to_string())?;
    }
    Ok(tauri::ipc::Response::new(Vec::new()))
}

fn radio_close_all() {
    for (_, s) in sessions().lock().unwrap_or_else(|e| e.into_inner()).drain() {
        s.done.store(true, SeqCst);
    }
}

/// Выключить станцию (0 — все).
#[tauri::command]
pub fn radio_close(id: u64) {
    if id == 0 {
        return radio_close_all();
    }
    if let Some(s) = sessions().lock().unwrap_or_else(|e| e.into_inner()).remove(&id) {
        s.done.store(true, SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn icy_strip() {
        // каждые 4 байта звука — метаданные: длина 1 (16 байт) с названием, потом пустые (длина 0)
        let mut meta = b"StreamTitle='A - B';".to_vec();
        meta.resize(32, 0);
        let mut stream = b"abcd".to_vec();
        stream.push(2);
        stream.extend_from_slice(&meta);
        stream.extend_from_slice(b"efgh");
        stream.push(0);
        stream.extend_from_slice(b"ij");
        let mut icy = Icy::new(4);
        let mut out = Vec::new();
        let mut title = None;
        // по кусочкам по 3 байта — разрезы в любых местах
        for c in stream.chunks(3) {
            if let Some(t) = icy.feed(c, &mut out) {
                title = Some(t);
            }
        }
        assert_eq!(out, b"abcdefghij");
        assert_eq!(title.as_deref(), Some("A - B"));
    }

    /// Настоящая станция (сеть): cargo test --lib radio::tests::real_stream -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_stream() {
        tauri::async_runtime::block_on(async {
            let c = Client::builder().build().unwrap();
            let mut r = c.get("https://icecast.radiofrance.fr/fip-midfi.mp3").header("Icy-MetaData", "1").send().await.unwrap();
            println!("status {} type {:?} metaint {:?}", r.status(), r.headers().get("content-type"), r.headers().get("icy-metaint"));
            let every = r.headers().get("icy-metaint").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
            let mut icy = every.map(Icy::new);
            let (mut got, mut out) = (0, Vec::new());
            while got < 300_000 {
                let c = r.chunk().await.unwrap().unwrap();
                out.clear();
                if let Some(t) = icy.as_mut().and_then(|i| i.feed(&c, &mut out)) {
                    println!("title: {t}");
                }
                got += c.len();
            }
            println!("read {got} bytes");
        });
    }
}
