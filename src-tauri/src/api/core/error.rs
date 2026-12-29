use std::time::Duration;

// как обрабатывать отказ: подождать, перевыпустить подписанный url или сдаться
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorClass {
    // подписанный url протух: повтор тем же url бесполезен, нужен новый
    Expired,
    // 429, 5xx, сеть: повтор с паузой помогает
    Passing,
    // 4xx и разбор ответа: повтор ничего не изменит
    Final,
}

// ошибка api, общая для всех источников: код важнее текста
#[derive(Debug)]
pub enum ApiError {
    NotFound,
    Unauthorized,
    // токен есть, но сервис его не принимает
    SessionExpired,
    Forbidden,
    // 410 Gone: ссылка или ресурс протух, повтор тем же адресом бесполезен
    Expired,
    // 429 с подсказкой из Retry-After, если сервер ее прислал
    RateLimited(Option<Duration>),
    Server(u16),
    Network(String),
    Parse(String),
    // сервис отдал капчу-заглушку: сеть заблокирована, и другой клиент не поможет
    Blocked,
    Other(String),
}

impl ApiError {
    pub fn class(&self) -> ErrorClass {
        match self {
            ApiError::Expired => ErrorClass::Expired,
            ApiError::RateLimited(_) | ApiError::Server(_) | ApiError::Network(_) => {
                ErrorClass::Passing
            }
            _ => ErrorClass::Final,
        }
    }

    // пауза, которую просил сервер
    pub fn hint(&self) -> Option<Duration> {
        match self {
            ApiError::RateLimited(hint) => *hint,
            _ => None,
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            ApiError::NotFound => write!(f, "не найдено"),
            ApiError::Unauthorized => write!(f, "unauthorized"),
            ApiError::SessionExpired => write!(f, "сессия истекла, войди заново"),
            ApiError::Forbidden => write!(f, "403"),
            ApiError::Expired => write!(f, "ссылка протухла"),
            ApiError::RateLimited(Some(hint)) => write!(f, "429, ждать {} с", hint.as_secs()),
            ApiError::RateLimited(None) => write!(f, "429"),
            ApiError::Server(s) => write!(f, "сервер {}", s),
            ApiError::Network(e) => write!(f, "сеть {}", e),
            ApiError::Parse(e) => write!(f, "json {}", e),
        ApiError::Blocked => write!(f, "сервис требует капчу: сеть заблокирована"),
            ApiError::Other(e) => write!(f, "{}", e),
        }
    }
}
