// шифрование данных на диске средствами системы. на windows это dpapi:
// ключ привязан к текущему пользователю, другой пользователь файл не прочтет,
// отдельный пароль и хранилище ключей не нужны

// dpapi только на windows: на других платформах данные пишутся как есть,
// проект все равно собирается под windows
#[cfg(windows)]
pub fn protect(data: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    unsafe {
        let mut input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = CryptProtectData(
            &mut input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        );
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        // буфер выделяет система, освобождать нужно тем же LocalFree
        LocalFree(output.pbData as *mut core::ffi::c_void);
        Some(bytes)
    }
}

#[cfg(windows)]
pub fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    unsafe {
        let mut input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = CryptUnprotectData(
            &mut input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        );
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData as *mut core::ffi::c_void);
        Some(bytes)
    }
}

#[cfg(not(windows))]
pub fn protect(data: &[u8]) -> Option<Vec<u8>> {
    Some(data.to_vec())
}

#[cfg(not(windows))]
pub fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
    Some(data.to_vec())
}

// строковый секрет для persisted-настроек: dpapi-шифр в hex с префиксом dpapi1:
// при любой ошибке остаётся как есть, чтобы не потерять пароль пользователя
pub fn seal_text(plain: &str) -> String {
    if plain.is_empty() {
        return String::new();
    }
    match protect(plain.as_bytes()) {
        Some(bytes) => {
            let mut out = String::from("dpapi1:");
            for b in bytes {
                out.push_str(&format!("{:02x}", b));
            }
            out
        }
        None => plain.to_string(),
    }
}

pub fn open_text(stored: &str) -> String {
    let Some(hex) = stored.strip_prefix("dpapi1:") else {
        return stored.to_string();
    };
    let bytes: Option<Vec<u8>> = (0..hex.len() / 2)
        .map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok())
        .collect();
    bytes
        .and_then(|b| unprotect(&b))
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_else(|| stored.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_hides_plain_text() {
        let secret = br#"{"token":"secret-token-value"}"#;
        let sealed = protect(secret).expect("dpapi зашифровал");
        // открытого текста в файле быть не должно
        assert!(!sealed.windows(secret.len()).any(|window| window == secret));
        assert_eq!(unprotect(&sealed).as_deref(), Some(&secret[..]));
    }

    #[test]
    fn garbage_is_rejected() {
        assert!(unprotect(b"not a dpapi blob").is_none());
    }
}
