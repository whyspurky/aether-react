// состояние входа youtube music: cookie-банка и sapisidhash.
// отдельно от auth-команд, чтобы api мог слать подпись без цикла зависимостей

use std::sync::{OnceLock, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug, Default)]
struct Jar {
    // все cookie в виде name=value; name2=value2
    header: String,
    sapisid: String,
    sapisid1p: Option<String>,
    sapisid3p: Option<String>,
}

static JAR: OnceLock<RwLock<Option<Jar>>> = OnceLock::new();

fn jar() -> &'static RwLock<Option<Jar>> {
    JAR.get_or_init(|| RwLock::new(None))
}

pub fn set_cookies(raw: Option<String>) -> Result<(), String> {
    let Some(raw) = raw.map(|value| value.trim().to_string()).filter(|value| !value.is_empty())
    else {
        *jar().write().unwrap_or_else(|e| e.into_inner()) = None;
        return Ok(());
    };

    let pairs = parse_pairs(&raw);
    if pairs.is_empty() {
        return Err("cookie не разобрались: нужен формат name=value или cookies.txt".into());
    }
    let find = |name: &str| {
        pairs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    };
    let sapisid = find("SAPISID")
        .or_else(|| find("__Secure-3PAPISID"))
        .ok_or_else(|| "в cookie нет SAPISID: войди в music.youtube.com и скопируй заново".to_string())?;

    let header = pairs
        .iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>()
        .join("; ");

    let next = Jar {
        header,
        sapisid,
        sapisid1p: find("__Secure-1PAPISID"),
        sapisid3p: find("__Secure-3PAPISID"),
    };
    *jar().write().unwrap_or_else(|e| e.into_inner()) = Some(next);
    Ok(())
}

pub fn cookie_header() -> Option<String> {
    jar().read().ok().and_then(|value| value.as_ref().map(|jar| jar.header.clone()))
}

// сессия google продлевается, пока по ней ходят: шлем RotateCookies тем же
// cookie, что и player, и складываем выданные Set-Cookie обратно в банку.
// false значит, что сервер ничего не поменял
pub async fn rotate() -> Result<bool, String> {
    let header = cookie_header().ok_or_else(|| "нет cookie".to_string())?;
    let response = crate::api::core::http::http()
        .post("https://accounts.youtube.com/RotateCookies")
        .header("Content-Type", "application/json")
        .header("Origin", "https://accounts.youtube.com")
        .header("Cookie", &header)
        .body("[000,\"-0000000000000000000\"]")
        .send()
        .await
        .map_err(|err| format!("rotate: {err}"))?;
    if !response.status().is_success() {
        return Err(format!("rotate: http {}", response.status()));
    }
    let mut pairs = parse_pairs(&header);
    let mut changed = false;
    for value in response.headers().get_all("set-cookie") {
        let Ok(text) = value.to_str() else { continue };
        let Some((pair, _)) = text.split_once(';') else { continue };
        let Some((name, value)) = pair.split_once('=') else { continue };
        let (name, value) = (name.trim(), value.trim());
        if name.is_empty() || value.is_empty() {
            continue;
        }
        match pairs.iter_mut().find(|(key, _)| key == name) {
            Some(slot) if slot.1 != value => {
                slot.1 = value.to_string();
                changed = true;
            }
            Some(_) => {}
            None => {
                pairs.push((name.to_string(), value.to_string()));
                changed = true;
            }
        }
    }
    if !changed {
        return Ok(false);
    }
    let find = |name: &str| {
        pairs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    };
    let Some(sapisid) = find("SAPISID").or_else(|| find("__Secure-3PAPISID")) else {
        return Err("rotate: в новых cookie нет SAPISID".into());
    };
    let next = Jar {
        header: pairs
            .iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join("; "),
        sapisid,
        sapisid1p: find("__Secure-1PAPISID"),
        sapisid3p: find("__Secure-3PAPISID"),
    };
    *jar().write().unwrap_or_else(|e| e.into_inner()) = Some(next);
    Ok(true)
}

// подпись sapisidhash: timestamp, sapisid и origin через пробел, sha1 в hex
pub fn authorization(origin: &str) -> Option<String> {
    let guard = jar().read().ok()?;
    let jar = guard.as_ref()?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let mut parts = vec![format!("SAPISIDHASH {ts}_{}", sha1_hex(format!("{ts} {} {origin}", jar.sapisid).as_bytes()))];
    if let Some(sapisid) = &jar.sapisid1p {
        parts.push(format!("SAPISID1PHASH {ts}_{}", sha1_hex(format!("{ts} {sapisid} {origin}").as_bytes())));
    }
    if let Some(sapisid) = &jar.sapisid3p {
        parts.push(format!("SAPISID3PHASH {ts}_{}", sha1_hex(format!("{ts} {sapisid} {origin}").as_bytes())));
    }
    Some(parts.join(" "))
}

fn parse_pairs(raw: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        // netscape-экспорт помечает httponly cookie префиксом #HttpOnly_
        let line = match line.strip_prefix("#HttpOnly_") {
            Some(rest) => rest,
            None if line.starts_with('#') => continue,
            None => line,
        };
        // cookies.txt: domain, flag, path, secure, expiry, name, value
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() >= 7 {
            out.push((fields[5].to_string(), fields[6].to_string()));
            continue;
        }
        for pair in line.split(';') {
            let Some((name, value)) = pair.trim().split_once('=') else {
                continue;
            };
            let name = name.trim();
            if name.is_empty() {
                continue;
            }
            out.push((name.to_string(), value.trim().to_string()));
        }
    }
    out
}

fn sha1_hex(data: &[u8]) -> String {
    let digest = sha1(data);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut state: [u32; 5] = [0x6745_2301, 0xefcd_ab89, 0x98ba_dcfe, 0x1032_5476, 0xc3d2_e1f0];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks(64) {
        let mut w = [0u32; 80];
        for (index, slot) in w.iter_mut().take(16).enumerate() {
            let offset = index * 4;
            *slot = u32::from_be_bytes([
                chunk[offset],
                chunk[offset + 1],
                chunk[offset + 2],
                chunk[offset + 3],
            ]);
        }
        for index in 16..80 {
            w[index] = (w[index - 3] ^ w[index - 8] ^ w[index - 14] ^ w[index - 16]).rotate_left(1);
        }

        let mut a = state[0];
        let mut b = state[1];
        let mut c = state[2];
        let mut d = state[3];
        let mut e = state[4];

        for (index, word) in w.iter().enumerate() {
            let (f, k) = match index {
                0..=19 => ((b & c) | ((!b) & d), 0x5a82_7999),
                20..=39 => (b ^ c ^ d, 0x6ed9_eba1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdc),
                _ => (b ^ c ^ d, 0xca62_c1d6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (index, word) in state.iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha1_matches_reference_vectors() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            sha1_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "84983e441c3bd26ebaae4aa1f95129e5e54670f1"
        );
    }

    #[test]
    fn cookies_txt_and_header_forms_both_parse() {
        let txt = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tabc123\n";
        set_cookies(Some(txt.into())).unwrap();
        assert!(cookie_header().unwrap().contains("SAPISID=abc123"));
        assert!(authorization("https://music.youtube.com").unwrap().starts_with("SAPISIDHASH "));

        set_cookies(Some("SAPISID=abc123; __Secure-3PAPISID=def".into())).unwrap();
        assert!(authorization("https://music.youtube.com").unwrap().contains("SAPISID3PHASH"));
        set_cookies(None).unwrap();
        assert!(cookie_header().is_none());
    }
}
