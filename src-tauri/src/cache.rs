// Кэш приложения: нескачанные треки, которые не нужно каждый раз тянуть с Яндекса (src/cache.js).
//
//   * «популярные» (в интерфейсе — «часто слушаемые») — трек дослушали pop_plays раз (по умолчанию 3): ложится в кэш
//     и живёт дольше всех. У каждого трека есть популярность (score): +1 за прослушивание и затухание вдвое за каждые
//     half_plays (по умолчанию 400) прослушиваний ДРУГИХ треков.
//     Часы не идут — затухание считается по прослушиваниям, поэтому неделя без приложения ничего не меняет,
//     а трек, который давно не включали, пока слушаешь другое, сползает к концу очереди;
//   * «текущий плейлист» — уже проигранные треки того, что сейчас слушается (альбом, плейлист, лайки…):
//     при переключении на другой плейлист такие треки (если они не популярные) удаляются;
//   * «Моя волна» — дослушанные треки волны: последние wave_max (по умолчанию 20), старые уходят сами;
//     смена плейлиста их не трогает (волна — не плейлист);
//   * лимит размера: популярным принадлежит pop_share % кэша (по умолчанию 70), остальное — текущему плейлисту и волне.
//     Все три числа — настройки (cache_config; окно «Настроить подробно…» в карточке «Кэш», src/player/cache.js).
//     Свободное место популярные занимают, но новый трек плейлиста или волны вытесняет их обратно до своей доли
//     (наименее популярные первыми). Свои — плейлист и волна — вытесняют друг друга, давние первыми.
//     Лимит 0 — кэш выключен (и очищен).
//
// Где лежит: системная папка кэша приложения (app_cache_dir) / tracks —
//   Windows: %LOCALAPPDATA%\<identifier>\tracks, Linux: $XDG_CACHE_HOME/<identifier>/tracks (обычно ~/.cache/…).
// Скачанные треки (download.rs) сюда не попадают — они и так на диске.
// Играется кэш тем же ymlocal://localhost/track/<id> и своим движком: download::open_local смотрит сюда,
// если трека нет среди скачанных. Файл берётся только по номеру трека и только из этой папки.
use crate::net;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

const INDEX_FILE: &str = "index.json";
const INDEX_MAX_BYTES: u64 = 8 * 1024 * 1024;
/// Сколько раз дослушать трек, чтобы он стал «популярным» (по умолчанию и границы настройки).
const POP_PLAYS: u32 = 3;
const POP_PLAYS_RANGE: (u32, u32) = (1, 20);
/// Популярность падает вдвое за столько прослушиваний других треков (~день-два, если слушать много).
const HALF_PLAYS: f64 = 400.0;
const HALF_PLAYS_RANGE: (f64, f64) = (50.0, 5000.0);
/// Доля кэша (%), которую популярные держат и при нехватке места; остальное — плейлисту и волне.
const POP_SHARE: u64 = 70;
const POP_SHARE_RANGE: (u64, u64) = (10, 90);
/// Сколько треков помнить в счётчике прослушиваний (самые давние забываются).
const PLAYS_MAX: usize = 5000;
const DEFAULT_LIMIT_MB: u64 = 1024;
const MAX_LIMIT_MB: u64 = 100 * 1024;
/// Сколько треков «Моей волны» держать по умолчанию и не больше какого числа.
const DEFAULT_WAVE_MAX: u32 = 20;
const MAX_WAVE: u32 = 500;
/// Сколько треков, загруженных заранее и так и не дослушанных, держать (свежие остаются, старые уходят).
const NEXT_MAX: usize = 4;
static LOCK: Mutex<()> = Mutex::new(());
static INFLIGHT: Mutex<Option<HashSet<String>>> = Mutex::new(None);

#[derive(Serialize, Deserialize, Clone)]
struct Item {
    size: u64,
    ext: String,
    /// популярный — живёт дольше; pl — проигран в текущем плейлисте
    #[serde(default)]
    pop: bool,
    #[serde(default)]
    pl: bool,
    /// дослушан в «Моей волне»
    #[serde(default)]
    wave: bool,
    /// загружен заранее — следующий в очереди (src/prefetch.js); дослушали — станет треком плейлиста или волны
    #[serde(default)]
    next: bool,
    last: u64,
}

#[derive(Serialize, Deserialize, Default, Clone, Copy)]
struct Plays {
    n: u32,
    last: u64,
    /// популярность на момент прослушивания номер t (Index.tick); 0 — старый индекс, берётся n
    #[serde(default)]
    s: f64,
    #[serde(default)]
    t: u64,
}

#[derive(Serialize, Deserialize)]
struct Index {
    limit_mb: u64,
    /// сохранять ли проигранные треки текущего плейлиста
    #[serde(default = "yes")]
    playlist: bool,
    /// ключ текущего плейлиста (src/cache.js: «album:123», «likes»…); другой — треки прошлого удаляются
    #[serde(default)]
    current: Option<String>,
    /// сколько последних треков «Моей волны» хранить (0 — волну не кэшировать)
    #[serde(default = "wave_default")]
    wave_max: u32,
    #[serde(default)]
    items: HashMap<String, Item>,
    #[serde(default)]
    plays: HashMap<String, Plays>,
    /// сколько треков дослушано всего — «часы» затухания популярности
    #[serde(default)]
    tick: u64,
    /// доля кэша для популярных (%), сколько прослушиваний до «популярного», за сколько прослушиваний других
    /// треков популярность падает вдвое — настройки; в старом индексе их нет — значения по умолчанию
    #[serde(default = "pop_share_default")]
    pop_share: u64,
    #[serde(default = "pop_plays_default")]
    pop_plays: u32,
    #[serde(default = "half_plays_default")]
    half_plays: f64,
}

fn yes() -> bool {
    true
}

fn wave_default() -> u32 {
    DEFAULT_WAVE_MAX
}

fn pop_share_default() -> u64 {
    POP_SHARE
}

fn pop_plays_default() -> u32 {
    POP_PLAYS
}

fn half_plays_default() -> f64 {
    HALF_PLAYS
}

impl Default for Index {
    fn default() -> Self {
        Self {
            limit_mb: DEFAULT_LIMIT_MB,
            playlist: true,
            current: None,
            wave_max: DEFAULT_WAVE_MAX,
            items: HashMap::new(),
            plays: HashMap::new(),
            tick: 0,
            pop_share: POP_SHARE,
            pop_plays: POP_PLAYS,
            half_plays: HALF_PLAYS,
        }
    }
}

/// Номер трека Яндекса — только цифры (из него собирается имя файла).
fn id_ok(id: &str) -> bool {
    (1..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_cache_dir().map(|d| d.join("tracks")).map_err(|e| format!("Нет папки кэша: {e}"))
}

fn file_of(dir: &std::path::Path, id: &str, it: &Item) -> PathBuf {
    let ext = if matches!(it.ext.as_str(), "mp3" | "flac" | "m4a" | "aac" | "ogg") { it.ext.as_str() } else { "mp3" };
    dir.join(format!("{id}.{ext}"))
}

fn read(app: &AppHandle) -> Index {
    let Ok(d) = dir(app) else { return Index::default() };
    match crate::download::read_capped(&d.join(INDEX_FILE), INDEX_MAX_BYTES) {
        Ok(Some(b)) => serde_json::from_slice(&b).unwrap_or_default(),
        _ => Index::default(),
    }
}

fn write(app: &AppHandle, idx: &Index) -> Result<(), String> {
    let d = dir(app)?;
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let tmp = d.join(".index.json.part");
    let body = serde_json::to_vec(idx).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, d.join(INDEX_FILE)).map_err(|e| e.to_string())
}

fn remove_item(d: &std::path::Path, idx: &mut Index, id: &str) {
    if let Some(it) = idx.items.remove(id) {
        let _ = std::fs::remove_file(file_of(d, id, &it));
    }
}

/// Популярность трека сейчас: с прослушивания номер t прошло tick − t прослушиваний — столько раз и затухла.
fn score(idx: &Index, id: &str) -> f64 {
    idx.plays.get(id).map_or(0.0, |p| {
        let base = if p.s > 0.0 { p.s } else { p.n as f64 };
        base * 0.5f64.powf(idx.tick.saturating_sub(p.t) as f64 / idx.half_plays.clamp(HALF_PLAYS_RANGE.0, HALF_PLAYS_RANGE.1))
    })
}

/// Освободить место до лимита. Популярные сверх своей доли уходят первыми (наименее популярные раньше);
/// в своей доле их не трогают, пока есть что убрать из плейлиста и волны (загруженные заранее, потом давние).
/// `keep` — только что добавленный трек, его не трогаем.
fn evict(d: &std::path::Path, idx: &mut Index, keep: Option<&str>) {
    let limit = idx.limit_mb.saturating_mul(1024 * 1024);
    let mut total: u64 = idx.items.values().map(|i| i.size).sum();
    if total <= limit {
        return;
    }
    let cap = limit * idx.pop_share.clamp(POP_SHARE_RANGE.0, POP_SHARE_RANGE.1) / 100;
    let mut pop_total: u64 = idx.items.values().filter(|i| i.pop).map(|i| i.size).sum();
    let mut pops: Vec<(String, f64, u64)> =
        idx.items.iter().filter(|(id, it)| it.pop && Some(id.as_str()) != keep).map(|(id, it)| (id.clone(), score(idx, id), it.size)).collect();
    pops.sort_by(|a, b| a.1.total_cmp(&b.1));
    let mut rest: Vec<(String, bool, u64, u64)> =
        idx.items.iter().filter(|(id, it)| !it.pop && Some(id.as_str()) != keep).map(|(id, it)| (id.clone(), it.next, it.last, it.size)).collect();
    rest.sort_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)));
    let (mut pi, mut ri) = (0, 0);
    while total > limit {
        let size = if pi < pops.len() && (pop_total > cap || ri >= rest.len()) {
            pi += 1;
            pop_total = pop_total.saturating_sub(pops[pi - 1].2);
            remove_item(d, idx, &pops[pi - 1].0);
            pops[pi - 1].2
        } else if ri < rest.len() {
            ri += 1;
            remove_item(d, idx, &rest[ri - 1].0);
            rest[ri - 1].3
        } else {
            break;
        };
        total = total.saturating_sub(size);
    }
}

/// Треки только из волны (не популярные и не из плейлиста): остаются последние wave_max, старые удаляются.
fn trim_wave(d: &std::path::Path, idx: &mut Index) {
    let mut w: Vec<(String, u64)> = idx.items.iter().filter(|(_, it)| it.wave && !it.pop && !it.pl).map(|(id, it)| (id.clone(), it.last)).collect();
    if w.len() <= idx.wave_max as usize {
        return;
    }
    w.sort_by(|a, b| b.1.cmp(&a.1)); // свежие первыми
    for (id, _) in w.into_iter().skip(idx.wave_max as usize) {
        remove_item(d, idx, &id);
    }
}

/// Загруженные заранее и не дослушанные (пропустили, очередь сменилась): остаются последние NEXT_MAX.
fn trim_next(d: &std::path::Path, idx: &mut Index) {
    let mut v: Vec<(String, u64)> =
        idx.items.iter().filter(|(_, it)| it.next && !it.pop && !it.pl && !it.wave).map(|(id, it)| (id.clone(), it.last)).collect();
    if v.len() <= NEXT_MAX {
        return;
    }
    v.sort_by(|a, b| b.1.cmp(&a.1));
    for (id, _) in v.into_iter().skip(NEXT_MAX) {
        remove_item(d, idx, &id);
    }
}

/// Другой плейлист — проигранные треки прошлого (кроме популярных) больше не нужны.
/// Треки волны остаются: у них свой счёт (trim_wave).
fn switch_playlist(d: &std::path::Path, idx: &mut Index, ctx: Option<&str>) {
    if idx.current.as_deref() == ctx {
        return;
    }
    idx.current = ctx.map(str::to_string);
    let old: Vec<String> = idx.items.iter().filter(|(_, it)| it.pl && !it.pop && !it.wave).map(|(id, _)| id.clone()).collect();
    for id in old {
        remove_item(d, idx, &id);
    }
    for it in idx.items.values_mut() {
        it.pl = false;
    }
}

/// Открыть трек из кэша для воспроизведения (download::open_local, если трек не скачан).
pub fn open(app: &AppHandle, id: &str) -> Option<(std::fs::File, PathBuf, u64)> {
    if !id_ok(id) {
        return None;
    }
    // Индекс не читаем: ymlocal:// просит файл кусками по 2 МБ, и разбирать индекс на каждый кусок незачем.
    // Имя файла собирается только из цифр номера и известного расширения — за пределы папки кэша не выйти.
    let d = dir(app).ok()?;
    let p = ["mp3", "flac", "m4a", "aac", "ogg"].iter().map(|e| d.join(format!("{id}.{e}"))).find(|p| p.is_file())?;
    let f = std::fs::File::open(&p).ok()?;
    let m = f.metadata().ok()?;
    if !m.is_file() || m.len() == 0 {
        return None;
    }
    Some((f, p, m.len()))
}

#[derive(Serialize)]
pub struct CacheInfo {
    dir: String,
    bytes: u64,
    count: usize,
    popular: usize,
    limit_mb: u64,
    playlist: bool,
    wave_max: u32,
    /// занято по видам (каждый трек считается один раз: популярный → плейлист → волна)
    pop_bytes: u64,
    pl_bytes: u64,
    wave_bytes: u64,
    pl_count: usize,
    wave_count: usize,
    pop_share: u64,
    pop_plays: u32,
    half_plays: f64,
}

/// Вид трека в кэше для подсчёта места: 0 — популярный, 1 — плейлист, 2 — волна.
fn kind(it: &Item) -> u8 {
    if it.pop {
        0
    } else if it.pl {
        1
    } else if it.wave {
        2
    } else {
        1
    }
}

#[tauri::command(async)]
pub fn cache_info(app: AppHandle) -> Result<CacheInfo, String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let idx = read(&app);
    let sum = |k: u8| idx.items.values().filter(|i| kind(i) == k).map(|i| i.size).sum::<u64>();
    let cnt = |k: u8| idx.items.values().filter(|i| kind(i) == k).count();
    Ok(CacheInfo {
        dir: dir(&app)?.to_string_lossy().into_owned(),
        bytes: idx.items.values().map(|i| i.size).sum(),
        count: idx.items.len(),
        popular: cnt(0),
        limit_mb: idx.limit_mb,
        playlist: idx.playlist,
        wave_max: idx.wave_max,
        pop_bytes: sum(0),
        pl_bytes: sum(1),
        wave_bytes: sum(2),
        pl_count: cnt(1),
        wave_count: cnt(2),
        pop_share: idx.pop_share,
        pop_plays: idx.pop_plays,
        half_plays: idx.half_plays,
    })
}

/// Номера треков в кэше — интерфейс по ним решает, играть ли трек с диска.
#[tauri::command(async)]
pub fn cache_ids(app: AppHandle) -> Vec<String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    read(&app).items.into_keys().collect()
}

/// Настройки: лимит (МБ, 0 — кэш выключен), «сохранять текущий плейлист», сколько треков «Моей волны» хранить
/// (0 — волну не кэшировать), доля популярных (%), прослушиваний до «популярного» и затухание популярности
/// (вдвое за столько прослушиваний других треков). Значения вне границ подрезаются. Возвращает номера, что остались.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn cache_config(
    app: AppHandle,
    limit_mb: Option<u64>,
    playlist: Option<bool>,
    wave_max: Option<u32>,
    pop_share: Option<u64>,
    pop_plays: Option<u32>,
    half_plays: Option<f64>,
) -> Result<Vec<String>, String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let d = dir(&app)?;
    let mut idx = read(&app);
    if let Some(mb) = limit_mb {
        idx.limit_mb = mb.min(MAX_LIMIT_MB);
    }
    if let Some(on) = playlist {
        idx.playlist = on;
        if !on {
            switch_playlist(&d, &mut idx, None);
        }
    }
    if let Some(n) = wave_max {
        idx.wave_max = n.min(MAX_WAVE);
        trim_wave(&d, &mut idx);
    }
    if let Some(v) = pop_share {
        idx.pop_share = v.clamp(POP_SHARE_RANGE.0, POP_SHARE_RANGE.1);
    }
    if let Some(v) = half_plays.filter(|v| v.is_finite()) {
        idx.half_plays = v.clamp(HALF_PLAYS_RANGE.0, HALF_PLAYS_RANGE.1);
    }
    if let Some(v) = pop_plays {
        // порог сменился — кто в кэше популярный, решается заново по тем же счётчикам прослушиваний
        idx.pop_plays = v.clamp(POP_PLAYS_RANGE.0, POP_PLAYS_RANGE.1);
        let n = idx.pop_plays;
        let plays = idx.plays.clone();
        for (id, it) in idx.items.iter_mut() {
            it.pop = plays.get(id).is_some_and(|p| p.n >= n);
        }
    }
    if idx.limit_mb == 0 {
        let ids: Vec<String> = idx.items.keys().cloned().collect();
        for id in ids {
            remove_item(&d, &mut idx, &id);
        }
    } else {
        evict(&d, &mut idx, None);
    }
    write(&app, &idx)?;
    Ok(idx.items.into_keys().collect())
}

/// Очистить кэш (счётчик прослушиваний остаётся — популярные снова наберутся сами).
#[tauri::command(async)]
pub fn cache_clear(app: AppHandle) -> Result<(), String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let d = dir(&app)?;
    let mut idx = read(&app);
    let ids: Vec<String> = idx.items.keys().cloned().collect();
    for id in ids {
        remove_item(&d, &mut idx, &id);
    }
    // на всякий случай — недокачанные куски и файлы, которые не удалились раньше (Windows не стирает открытый файл)
    if let Ok(rd) = std::fs::read_dir(&d) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            let ours = n.ends_with(".part")
                || n.split_once('.').is_some_and(|(stem, ext)| id_ok(stem) && matches!(ext, "mp3" | "flac" | "m4a" | "aac" | "ogg"));
            if ours && e.file_type().is_ok_and(|t| t.is_file()) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    write(&app, &idx)
}

/// Трек из кэша не открылся (повреждён) — забыть его.
#[tauri::command(async)]
pub fn cache_forget(app: AppHandle, id: String) -> Result<(), String> {
    if !id_ok(&id) {
        return Ok(());
    }
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let d = dir(&app)?;
    let mut idx = read(&app);
    remove_item(&d, &mut idx, &id);
    write(&app, &idx)
}

#[tauri::command(async)]
pub fn cache_open_dir(app: AppHandle) -> Result<(), String> {
    let d = dir(&app)?;
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    app.opener().open_path(d.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

/// Трек дослушан (src/cache.js). `ctx` — ключ текущего плейлиста (None — волна и прочее, не плейлист),
/// `wave` — играет «Моя волна», `downloaded` — трек уже скачан (тогда только счётчик). Решает, класть ли трек в кэш, и при необходимости
/// скачивает его с Яндекса. Возвращает true, если трек теперь в кэше.
#[tauri::command]
pub async fn cache_played(app: AppHandle, id: String, ctx: Option<String>, wave: Option<bool>, downloaded: bool) -> Result<bool, String> {
    if !id_ok(&id) {
        return Ok(false);
    }
    let ctx = ctx.filter(|c| (1..=120).contains(&c.len()) && c.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '-' | '_')));
    let d = dir(&app)?;
    let need = {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut idx = read(&app);
        let t = now();
        idx.tick += 1;
        let (tick, s) = (idx.tick, score(&idx, &id) + 1.0);
        let idx_pop_plays = idx.pop_plays.clamp(POP_PLAYS_RANGE.0, POP_PLAYS_RANGE.1);
        let p = idx.plays.entry(id.clone()).or_default();
        p.n = p.n.saturating_add(1);
        p.last = t;
        p.s = s;
        p.t = tick;
        let pop = p.n >= idx_pop_plays;
        if idx.plays.len() > PLAYS_MAX {
            let mut v: Vec<(String, u64)> = idx.plays.iter().map(|(k, p)| (k.clone(), p.last)).collect();
            v.sort_by_key(|x| x.1);
            for (k, _) in v.into_iter().take(idx.plays.len() - PLAYS_MAX) {
                if !idx.items.contains_key(&k) {
                    idx.plays.remove(&k);
                }
            }
        }
        let in_pl = idx.playlist && ctx.is_some();
        let in_wave = wave == Some(true) && ctx.is_none() && idx.wave_max > 0;
        let target = if idx.playlist { ctx.clone() } else { None };
        switch_playlist(&d, &mut idx, target.as_deref());
        let mut need = false;
        if let Some(it) = idx.items.get_mut(&id) {
            it.pop |= pop;
            it.pl |= in_pl;
            it.wave |= in_wave;
            it.last = t;
        } else if !downloaded && idx.limit_mb > 0 && (pop || in_pl || in_wave) {
            need = true;
        }
        write(&app, &idx)?;
        if !need {
            return Ok(idx.items.contains_key(&id));
        }
        (pop, in_pl, in_wave)
    };
    // один и тот же трек не качаем дважды одновременно
    {
        let mut g = INFLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        let set = g.get_or_insert_with(HashSet::new);
        if !set.insert(id.clone()) {
            return Ok(false);
        }
    }
    let res = fetch_into(&app, &d, &id, need, false, false).await;
    inflight_done(&id);
    res
}

/// Один и тот же трек не качаем дважды одновременно (дослушан и загрузка заранее). false — уже качается.
fn inflight_take(id: &str) -> bool {
    let mut g = INFLIGHT.lock().unwrap_or_else(|e| e.into_inner());
    g.get_or_insert_with(HashSet::new).insert(id.to_string())
}

fn inflight_done(id: &str) {
    if let Ok(mut g) = INFLIGHT.lock() {
        if let Some(s) = g.as_mut() {
            s.remove(id);
        }
    }
}

/// Следующий трек очереди — на диск заранее (src/prefetch.js): переключение на него играет с диска, без запросов
/// к Яндексу. `low` — экономное качество, как у плеера. Кэш выключен — ничего не делает. true — трек в кэше.
#[tauri::command]
pub async fn cache_prefetch(app: AppHandle, id: String, low: Option<bool>) -> Result<bool, String> {
    if !id_ok(&id) {
        return Ok(false);
    }
    let d = dir(&app)?;
    {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let idx = read(&app);
        if idx.limit_mb == 0 {
            return Ok(false);
        }
        if idx.items.contains_key(&id) {
            return Ok(true);
        }
    }
    if crate::download::has_local(&app, &id) {
        return Ok(false); // скачан — и так играет с диска
    }
    if !inflight_take(&id) {
        return Ok(false);
    }
    let res = fetch_into(&app, &d, &id, (false, false, false), true, low == Some(true)).await;
    inflight_done(&id);
    res
}

async fn fetch_into(app: &AppHandle, d: &std::path::Path, id: &str, (pop, pl, wave): (bool, bool, bool), next: bool, low: bool) -> Result<bool, String> {
    let url = net::track_url_q(id, low).await?;
    let bytes = net::fetch_media(&url).await?;
    if bytes.len() < 1024 {
        return Err("Сервер вернул пустой файл".into());
    }
    let ext = if bytes.starts_with(b"fLaC") { "flac" } else if bytes.len() > 8 && &bytes[4..8] == b"ftyp" { "m4a" } else { "mp3" };
    std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    let item = Item { size: bytes.len() as u64, ext: ext.into(), pop, pl, wave, next, last: now() };
    let tmp = d.join(format!(".{id}.part"));
    {
        let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    drop(bytes);
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut idx = read(app);
    // пока качали, кэш выключили, отключили плейлист или волну (а трек не популярный) — не нужен
    if idx.limit_mb == 0 || (!pop && pl && !idx.playlist) || (!pop && !pl && wave && idx.wave_max == 0) {
        let _ = std::fs::remove_file(&tmp);
        return Ok(false);
    }
    // пока качали заранее, трек уже попал в кэш другим путём (дослушан) — второй файл не нужен
    if next && idx.items.contains_key(id) {
        let _ = std::fs::remove_file(&tmp);
        return Ok(true);
    }
    std::fs::rename(&tmp, file_of(d, id, &item)).map_err(|e| e.to_string())?;
    idx.items.insert(id.to_string(), item);
    trim_wave(d, &mut idx);
    trim_next(d, &mut idx);
    evict(d, &mut idx, Some(id));
    write(app, &idx)?;
    Ok(idx.items.contains_key(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn it(size: u64, pop: bool, pl: bool, last: u64) -> Item {
        Item { size, ext: "mp3".into(), pop, pl, wave: false, next: false, last }
    }

    #[test]
    fn wave_trim_and_switch() {
        let d = std::env::temp_dir().join(format!("yd-cache-wave-{}", std::process::id()));
        let mut idx = Index { wave_max: 2, current: Some("album:1".into()), ..Default::default() };
        for (id, last) in [("1", 10), ("2", 30), ("3", 20)] {
            idx.items.insert(id.into(), Item { wave: true, ..it(1, false, false, last) });
        }
        idx.items.insert("4".into(), Item { wave: true, ..it(1, true, false, 1) }); // популярный — не в счёт волны
        trim_wave(&d, &mut idx);
        assert!(!idx.items.contains_key("1") && idx.items.contains_key("2") && idx.items.contains_key("3") && idx.items.contains_key("4"));
        // смена плейлиста треки волны не трогает
        switch_playlist(&d, &mut idx, Some("album:2"));
        assert!(idx.items.contains_key("2") && idx.items.contains_key("3"));
    }

    #[test]
    fn next_trim() {
        let d = std::env::temp_dir().join(format!("yd-cache-next-{}", std::process::id()));
        let mut idx = Index::default();
        for k in 0..6u64 {
            idx.items.insert(k.to_string(), Item { next: true, ..it(1, false, false, k) });
        }
        idx.items.insert("9".into(), Item { next: true, ..it(1, false, true, 0) }); // дослушан в плейлисте — не в счёт
        trim_next(&d, &mut idx);
        assert!(!idx.items.contains_key("0") && !idx.items.contains_key("1"));
        assert!(["2", "3", "4", "5", "9"].iter().all(|k| idx.items.contains_key(*k)));
    }

    #[test]
    fn ids() {
        assert!(id_ok("12345"));
        assert!(!id_ok("12a"));
        assert!(!id_ok("../1"));
        assert!(!id_ok(""));
    }

    #[test]
    fn evict_order() {
        let d = std::env::temp_dir().join(format!("yd-cache-{}", std::process::id()));
        let mut idx = Index { limit_mb: 2, ..Default::default() };
        let mb = 1024 * 1024;
        idx.items.insert("1".into(), it(mb, true, false, 10)); // популярный, давний
        idx.items.insert("2".into(), it(mb, false, true, 50)); // плейлист, свежий
        idx.items.insert("3".into(), it(mb, false, true, 20)); // плейлист, старый
        idx.plays.insert("1".into(), Plays { n: 5, last: 10, ..Default::default() });
        evict(&d, &mut idx, None);
        // сверх лимита — 1 МБ: уходит старый трек плейлиста, популярный остаётся
        assert!(idx.items.contains_key("1") && idx.items.contains_key("2") && !idx.items.contains_key("3"));
    }

    #[test]
    fn pop_share() {
        let d = std::env::temp_dir().join(format!("yd-cache-share-{}", std::process::id()));
        let mb = 1024 * 1024;
        // 10 МБ: популярные заняли 9 (взяли свободное), пришёл трек плейлиста — популярные уходят до 7, наименее популярные первыми
        let mut idx = Index { limit_mb: 10, tick: 100, ..Default::default() };
        for k in 0..9u64 {
            idx.items.insert(k.to_string(), it(mb, true, false, 0));
            idx.plays.insert(k.to_string(), Plays { n: 3, s: 10.0 - k as f64, t: 100, ..Default::default() });
        }
        idx.items.insert("p".into(), it(3 * mb, false, true, 0));
        evict(&d, &mut idx, Some("p"));
        assert!(idx.items.contains_key("p") && !idx.items.contains_key("8") && !idx.items.contains_key("7"));
        assert_eq!(idx.items.values().filter(|i| i.pop).count(), 7);
        // популярные в своей доле (6 + новый = 7): новый популярный вытесняет трек плейлиста, а не другой популярный
        idx.items.insert("q".into(), it(mb, true, false, 0));
        idx.items.remove("0");
        idx.items.insert("r".into(), it(mb, false, true, 0));
        evict(&d, &mut idx, Some("q"));
        assert!(idx.items.contains_key("q") && idx.items.contains_key("1"));
    }

    #[test]
    fn settings_defaults_and_bounds() {
        // старый index.json без новых полей — значения по умолчанию
        let old: Index = serde_json::from_str(r#"{"limit_mb":1024}"#).unwrap();
        assert_eq!((old.pop_share, old.pop_plays, old.half_plays), (POP_SHARE, POP_PLAYS, HALF_PLAYS));
        // доля из настроек влияет на вытеснение: 40 % от 10 МБ — популярные уходят до 4 МБ
        let d = std::env::temp_dir().join(format!("yd-cache-share40-{}", std::process::id()));
        let mb = 1024 * 1024;
        let mut idx = Index { limit_mb: 10, tick: 10, pop_share: 40, ..Default::default() };
        for k in 0..9u64 {
            idx.items.insert(k.to_string(), it(mb, true, false, 0));
            idx.plays.insert(k.to_string(), Plays { n: 3, s: 10.0 - k as f64, t: 10, ..Default::default() });
        }
        idx.items.insert("w".into(), it(6 * mb, false, true, 0));
        evict(&d, &mut idx, Some("w"));
        assert_eq!(idx.items.values().filter(|i| i.pop).count(), 4);
        // затухание из настроек: вдвое быстрее — вдвое меньше популярность за то же число прослушиваний
        let mut a = Index { tick: 200, half_plays: 100.0, ..Default::default() };
        a.plays.insert("x".into(), Plays { n: 4, s: 4.0, t: 100, ..Default::default() });
        assert!((score(&a, "x") - 2.0).abs() < 1e-9);
    }

    #[test]
    fn score_decay() {
        let mut idx = Index { tick: 5000, ..Default::default() };
        idx.plays.insert("old".into(), Plays { n: 10, s: 10.0, t: 5000 - 4 * HALF_PLAYS as u64, ..Default::default() }); // 10 → 0,625
        idx.plays.insert("new".into(), Plays { n: 3, s: 3.0, t: 4990, ..Default::default() });
        idx.plays.insert("legacy".into(), Plays { n: 4, ..Default::default() }); // старый индекс: s = n, t = 0
        assert!(score(&idx, "old") < 1.0 && score(&idx, "new") > 2.9 && score(&idx, "legacy") > 0.0);
    }

    #[test]
    fn playlist_switch() {
        let d = std::env::temp_dir().join(format!("yd-cache-sw-{}", std::process::id()));
        let mut idx = Index { current: Some("album:1".into()), ..Default::default() };
        idx.items.insert("1".into(), it(1, true, true, 0));
        idx.items.insert("2".into(), it(1, false, true, 0));
        switch_playlist(&d, &mut idx, Some("album:2"));
        assert!(idx.items.contains_key("1") && !idx.items.contains_key("2"));
        assert!(!idx.items["1"].pl);
        assert_eq!(idx.current.as_deref(), Some("album:2"));
    }
}
