// защита медиа-запросов: подписанный url приходит из внешнего api, поэтому
// перед каждым запросом и редиректом проверяем хост, порт и отсутствие ip-literal

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

use url::Host;
use wreq::dns::{Addrs, Name, Resolve, Resolving};

use crate::api::core::dns::DohResolver;
use crate::api::core::net::Policy;

// домены, с которых реально приходят потоки soundcloud, ytmusic и yt-dlp
const MEDIA_HOSTS: &[&str] = &[
    "sndcdn.com",
    "soundcloud.com",
    "soundcloud.cloud",
    "googlevideo.com",
    "youtube.com",
    "ytimg.com",
    "ggpht.com",
    "googleusercontent.com",
];

pub fn validate_media_url(raw: &str) -> Result<(), String> {
    let parsed = url::Url::parse(raw).map_err(|e| format!("url: {e}"))?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err(format!("схема не поддерживается: {scheme}"));
    }
    let Some(host) = parsed.host_str() else {
        return Err("url без хоста".into());
    };
    let host = host.to_ascii_lowercase();
    // в тестах сеть поднимается на loopback: настоящие запросы так не выпускаем
    #[cfg(test)]
    if host == "localhost" || host == "127.0.0.1" || host == "::1" {
        return Ok(());
    }
    if matches!(parsed.host(), Some(Host::Ipv4(_)) | Some(Host::Ipv6(_))) {
        return Err("ip-literal запрещен".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("credentials в url запрещены".into());
    }
    // url::Url::port() уже отбрасывает стандартный порт схемы
    if parsed.port().is_some() {
        return Err("нестандартный порт запрещен".into());
    }
    let allowed = MEDIA_HOSTS
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")));
    if !allowed {
        return Err(format!("хост не в allow-list: {}", truncate_host(&host)));
    }
    Ok(())
}

fn truncate_host(host: &str) -> String {
    host.chars().take(80).collect()
}

pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

// диапазоны проверяются вручную: методы is_global/is_reserved в std еще нестабильны
fn is_public_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    let non_public = o[0] == 0
        || o[0] == 10
        || (o[0] == 100 && (o[1] & 0xc0) == 64)
        || o[0] == 127
        || (o[0] == 169 && o[1] == 254)
        || (o[0] == 172 && (o[1] & 0xf0) == 16)
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 192 && o[1] == 88 && o[2] == 99)
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 198 && (o[1] & 0xfe) == 18)
        || (o[0] == 192 && o[1] == 31 && o[2] == 196)
        || (o[0] == 192 && o[1] == 52 && o[2] == 193)
        || (o[0] == 192 && o[1] == 175 && o[2] == 48)
        || o[0] >= 224;
    let documentation = (o[0] == 192 && o[1] == 0 && o[2] == 2)
        || (o[0] == 198 && o[1] == 51 && o[2] == 100)
        || (o[0] == 203 && o[1] == 0 && o[2] == 113);
    !(non_public || documentation)
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    let s = ip.segments();
    let unspecified = s.iter().all(|segment| *segment == 0);
    let loopback = s[0..7].iter().all(|segment| *segment == 0) && s[7] == 1;
    let multicast = (s[0] & 0xff00) == 0xff00;
    let unique_local = (s[0] & 0xfe00) == 0xfc00;
    let link_local = (s[0] & 0xffc0) == 0xfe80;
    let site_local = (s[0] & 0xffc0) == 0xfec0;
    let documentation = s[0] == 0x2001 && s[1] == 0x0db8;
    let discard = s[0] == 0x0100 && s[1] == 0 && s[2] == 0 && s[3] == 0;
    let orchid = s[0] == 0x2001 && ((s[1] & 0xfff0) == 0x0010 || (s[1] & 0xfff0) == 0x0020);
    let teredo = s[0] == 0x2001 && s[1] == 0;
    let v4_compat = s[0..6].iter().all(|segment| *segment == 0);
    !(unspecified
        || loopback
        || multicast
        || unique_local
        || link_local
        || site_local
        || documentation
        || discard
        || orchid
        || teredo
        || v4_compat)
}

struct PublicResolver {
    inner: Option<Arc<DohResolver>>,
}

impl Resolve for PublicResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        let inner = self.inner.clone();
        Box::pin(async move {
            let ips: Vec<IpAddr> = match inner {
                Some(resolver) => resolver
                    .resolve(name)
                    .await?
                    .map(|addr| addr.ip())
                    .collect(),
                None => {
                    let found = tokio::time::timeout(
                        std::time::Duration::from_secs(3),
                        tokio::net::lookup_host((host.as_str(), 0)),
                    )
                    .await
                    .map_err(|_| {
                        std::io::Error::new(std::io::ErrorKind::TimedOut, "dns не ответил")
                    })??;
                    found.map(|addr| addr.ip()).collect()
                }
            };
            // резолвер уже вернул адреса: соединение пойдет ровно на них, без второго dns
            let public: Vec<SocketAddr> = ips
                .into_iter()
                .filter(|ip| {
                    if cfg!(test) && ip.is_loopback() {
                        return true;
                    }
                    is_public_ip(*ip)
                })
                .map(|ip| SocketAddr::new(ip, 0))
                .collect();
            if public.is_empty() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!("dns вернул только непубличные адреса для {}", truncate_host(&host)),
                )
                .into());
            }
            Ok(Box::new(public.into_iter()) as Addrs)
        })
    }
}

// медиа-клиенты получают резолвер, который отбрасывает loopback, приватные
// и служебные диапазоны; без doh остается системный резолвер с той же проверкой
pub fn public_resolver(inner: Option<Arc<DohResolver>>) -> Arc<dyn Resolve> {
    Arc::new(PublicResolver { inner })
}

// редиректы проверяются так же, как исходный url: цепочка не длиннее 10
pub fn media_redirect_policy() -> Policy {
    Policy::custom(|attempt| {
        if attempt.previous.len() > 10 {
            return attempt.error("redirect: больше 10 переходов");
        }
        match validate_media_url(&attempt.uri.to_string()) {
            Ok(()) => attempt.follow(),
            Err(reason) => attempt.error(format!("redirect: {reason}")),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_known_media_hosts_on_default_ports() {
        assert!(validate_media_url("https://cf-media.sndcdn.com/a.mp3?x=1").is_ok());
        assert!(validate_media_url("https://playback.media-streaming.soundcloud.cloud/a").is_ok());
        assert!(validate_media_url("https://rr3---sn.googlevideo.com/videoplayback").is_ok());
        assert!(validate_media_url("https://sndcdn.com/a").is_ok());
        assert!(validate_media_url("https://cf-media.sndcdn.com:443/a").is_ok());
    }

    #[test]
    fn rejects_ip_literals_credentials_ports_and_foreign_hosts() {
        assert!(validate_media_url("https://1.2.3.4/a").is_err());
        assert!(validate_media_url("https://[::1]/a").is_err());
        assert!(validate_media_url("https://user:pass@cf-media.sndcdn.com/a").is_err());
        assert!(validate_media_url("https://user@cf-media.sndcdn.com/a").is_err());
        assert!(validate_media_url("https://cf-media.sndcdn.com:8443/a").is_err());
        assert!(validate_media_url("https://evil.example/a").is_err());
        assert!(validate_media_url("https://sndcdn.com.evil.example/a").is_err());
        assert!(validate_media_url("ftp://cf-media.sndcdn.com/a").is_err());
        assert!(validate_media_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn only_public_addresses_pass_the_resolver_filter() {
        for public in ["1.1.1.1", "8.8.8.8", "142.250.74.206", "2606:4700:4700::1111"] {
            assert!(is_public_ip(public.parse().unwrap()), "{public}");
        }
        for private in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.1.1",
            "100.64.0.1",
            "198.18.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "fc00::1",
            "fe80::1",
            "2001:db8::1",
            "ff02::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!is_public_ip(private.parse().unwrap()), "{private}");
        }
    }
}
