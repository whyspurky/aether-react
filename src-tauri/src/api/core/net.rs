// единственное место, где проект знает, какая http-библиотека внутри.
// звук облака отличает клиента по отпечатку tls и h2, поэтому у нас wreq:
// у обычного клиента нет эмуляции отпечатка. если однажды понадобится замена,
// правится этот файл и dns.rs, остальной код зовет только эти имена.

pub use wreq::redirect::Policy;
pub use wreq::{Client, ClientBuilder, RequestBuilder, Response};

// какие отпечатки умеем подделывать: имена наши, библиотечные не протекают наружу
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fingerprint {
    Chrome,
    Firefox,
}

impl Fingerprint {
    fn profile(self) -> wreq_util::Profile {
        match self {
            Fingerprint::Chrome => wreq_util::Profile::Chrome149,
            Fingerprint::Firefox => wreq_util::Profile::Firefox151,
        }
    }
}

// альтернативный отпечаток нужен на 403: смена профиля обходит проверку
pub fn emulation(fingerprint: Fingerprint) -> wreq_util::Emulation {
    wreq_util::Emulation::builder()
        .profile(fingerprint.profile())
        .platform(wreq_util::Platform::Windows)
        .build()
}

// прокси строкой вида socks5://host:port, ошибку разбора отдаем как none
pub fn proxy(url: &str) -> Option<wreq::Proxy> {
    wreq::Proxy::all(url).ok()
}
