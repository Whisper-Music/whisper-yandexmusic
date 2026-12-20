//! Сеть плагинов: только в интернет, не в локальную сеть (plugin_fetch — plugins.rs, радио — radio.rs).
//! Имя сайта проверяется ещё при выдаче разрешения (net_origin / radio_origin: не IP, не .local и т. п.), но имя
//! может указывать на адрес домашней сети (DNS-подмена, «rebinding»). Поэтому соединяемся только с адресами, которые
//! вернул ЭТОТ распознаватель, а он отказывает, если среди ответов DNS есть хоть один частный, loopback, link-local,
//! CGNAT, групповой или служебный адрес. reqwest повторно имя не разрешает: соединение идёт ровно на проверенные
//! адреса, и каждый переход (redirect) снова проходит через распознаватель.
//! С прокси имя сайта разрешает прокси: тогда перед запросом проверяем имя сами (без гарантии от подмены между
//! проверкой и запросом), а сам прокси — адрес, который выбрал человек, — пропускаем.
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::sync::Arc;
use tauri_plugin_http::reqwest::dns::{Addrs, Name, Resolve, Resolving};

/// Адрес в открытом интернете (не локальная сеть, не служебный диапазон).
pub fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => public_v4(a),
        IpAddr::V6(a) => public_v6(a),
    }
}
fn public_v4(a: Ipv4Addr) -> bool {
    let o = a.octets();
    !(a.is_private()
        || a.is_loopback()
        || a.is_link_local()
        || a.is_broadcast()
        || a.is_unspecified()
        || a.is_multicast()
        || a.is_documentation()
        || o[0] == 0
        || (o[0] == 100 && (o[1] & 0xC0) == 64) // 100.64.0.0/10 — CGNAT
        || (o[0] == 192 && o[1] == 0 && o[2] == 0) // 192.0.0.0/24 — служебные
        || (o[0] == 198 && (o[1] & 0xFE) == 18) // 198.18.0.0/15 — испытательные
        || o[0] >= 240)
}
fn public_v6(a: Ipv6Addr) -> bool {
    let s = a.segments();
    if let Some(v4) = a.to_ipv4_mapped() {
        return public_v4(v4);
    }
    // ::a.b.c.d (устаревший вид) и 64:ff9b::/96 (NAT64) — внутри IPv4: проверяем его
    if s[..6] == [0, 0, 0, 0, 0, 0] || (s[0] == 0x64 && s[1] == 0xff9b && s[2..6] == [0, 0, 0, 0]) {
        let v4 = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
        return !a.is_loopback() && !a.is_unspecified() && public_v4(v4);
    }
    !(a.is_loopback()
        || a.is_unspecified()
        || a.is_multicast()
        || (s[0] & 0xfe00) == 0xfc00 // fc00::/7 — свои адреса сети
        || (s[0] & 0xffc0) == 0xfe80 // fe80::/10 — link-local
        || (s[0] & 0xffc0) == 0xfec0 // fec0::/10 — устаревший site-local
        || (s[0] == 0x2001 && s[1] == 0x0db8)) // документация
}

/// Разрешить имя и проверить ВСЕ адреса. Ошибка — если ответа нет или хоть один адрес не публичный.
pub fn resolve_public(host: &str) -> Result<Vec<std::net::SocketAddr>, String> {
    let addrs: Vec<_> = (host, 0u16).to_socket_addrs().map_err(|e| format!("сайт не найден: {e}"))?.collect();
    if addrs.is_empty() {
        return Err("сайт не найден".into());
    }
    if let Some(a) = addrs.iter().find(|a| !public_ip(a.ip())) {
        return Err(format!("{host} ведёт в локальную сеть ({}) — туда плагинам нельзя", a.ip()));
    }
    Ok(addrs)
}

/// Распознаватель для reqwest: только публичные адреса; proxy — имя прокси (его адрес не проверяется).
pub struct PublicOnly {
    pub proxy_host: Option<String>,
}
impl Resolve for PublicOnly {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_ascii_lowercase();
        let is_proxy = self.proxy_host.as_deref().is_some_and(|p| p.eq_ignore_ascii_case(&host));
        Box::pin(async move {
            let h = host.clone();
            let addrs = tauri::async_runtime::spawn_blocking(move || {
                if is_proxy {
                    (h.as_str(), 0u16).to_socket_addrs().map(|i| i.collect::<Vec<_>>()).map_err(|e| e.to_string())
                } else {
                    resolve_public(&h)
                }
            })
            .await
            .map_err(|e| Box::new(std::io::Error::other(e.to_string())) as Box<dyn std::error::Error + Send + Sync>)?
            .map_err(|e| Box::new(std::io::Error::other(e)) as Box<dyn std::error::Error + Send + Sync>)?;
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

/// Текст ошибки reqwest вместе с причинами: «ведёт в локальную сеть» прячется внутри.
pub fn why(e: &dyn std::error::Error) -> String {
    let mut s = e.to_string();
    let mut cur = e.source();
    while let Some(c) = cur {
        let t = c.to_string();
        if !s.contains(&t) {
            s.push_str(": ");
            s.push_str(&t);
        }
        cur = c.source();
    }
    s
}

/// Распознаватель для клиента плагина; при прокси — заодно проверка имени сайта заранее.
pub async fn guard(url_host: &str, proxy: Option<&str>) -> Result<Arc<PublicOnly>, String> {
    let proxy_host = proxy.and_then(|p| tauri_plugin_http::reqwest::Url::parse(p).ok()).and_then(|u| u.host_str().map(str::to_string));
    if proxy_host.is_some() {
        let h = url_host.to_string();
        tauri::async_runtime::spawn_blocking(move || resolve_public(&h)).await.map_err(|e| e.to_string())??;
    }
    Ok(Arc::new(PublicOnly { proxy_host }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        for bad in ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "255.255.255.255",
            "224.0.0.1", "198.18.0.1", "::1", "::", "fe80::1", "fd00::1", "fc00::1", "::ffff:192.168.1.1", "::ffff:127.0.0.1",
            "64:ff9b::a00:1", "::10.0.0.1", "2001:db8::1"] {
            assert!(!public_ip(bad.parse().unwrap()), "{bad}");
        }
        for ok in ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"] {
            assert!(public_ip(ok.parse().unwrap()), "{ok}");
        }
    }

    #[test]
    fn localhost_names() {
        assert!(resolve_public("localhost").is_err());
    }
}
