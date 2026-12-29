use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, OnceLock};

// запрет сна живет в отдельном потоке: SetThreadExecutionState действует на поток-вызыватель
static KEEP_AWAKE: OnceLock<Mutex<Option<Sender<bool>>>> = OnceLock::new();

fn keep_awake_sender() -> &'static Mutex<Option<Sender<bool>>> {
    KEEP_AWAKE.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<bool>();
        let spawned = std::thread::Builder::new()
            .name("aether-keep-awake".into())
            .spawn(move || {
                let mut active = false;
                while let Ok(want) = rx.recv() {
                    if want == active {
                        continue;
                    }
                    active = want;
                    apply_keep_awake(want);
                }
                if active {
                    apply_keep_awake(false);
                }
            });
        if let Err(err) = spawned {
            log::warn!("[power] поток запрета сна не запустился: {err}");
        }
        Mutex::new(Some(tx))
    })
}

#[cfg(windows)]
fn apply_keep_awake(active: bool) {
    use windows_sys::Win32::System::Power::{
        SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
    };
    let flags = if active {
        ES_CONTINUOUS | ES_SYSTEM_REQUIRED
    } else {
        ES_CONTINUOUS
    };
    unsafe {
        SetThreadExecutionState(flags);
    }
}

#[cfg(not(windows))]
fn apply_keep_awake(_active: bool) {}

// система не должна засыпать, пока играет музыка
#[tauri::command]
pub fn set_keep_awake(active: bool) {
    let lock = keep_awake_sender().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(tx) = lock.as_ref() {
        let _ = tx.send(active);
    }
}

#[cfg(windows)]
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const RUN_VALUE: &str = "Aether";

#[cfg(windows)]
#[tauri::command]
pub fn autostart_get() -> Result<bool, String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey_with_flags(RUN_KEY, KEY_READ)
        .map_err(|e| e.to_string())?;
    let value: Result<String, _> = key.get_value(RUN_VALUE);
    Ok(value.is_ok())
}

#[cfg(windows)]
#[tauri::command]
pub fn autostart_set(enabled: bool) -> Result<(), String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_WRITE};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey_with_flags(RUN_KEY, KEY_WRITE)
        .or_else(|_| hkcu.create_subkey(RUN_KEY).map(|(key, _)| key))
        .map_err(|e| e.to_string())?;

    if enabled {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let command = format!("\"{}\"", exe.display());
        key.set_value(RUN_VALUE, &command)
            .map_err(|e| e.to_string())?;
        return Ok(());
    }

    match key.delete_value(RUN_VALUE) {
        Ok(()) => Ok(()),
        // значения нет - автозапуск уже выключен
        Err(err) => match autostart_get() {
            Ok(false) => Ok(()),
            _ => Err(err.to_string()),
        },
    }
}

#[cfg(not(windows))]
#[tauri::command]
pub fn autostart_get() -> Result<bool, String> {
    Err("автозапуск доступен только в windows".into())
}

#[cfg(not(windows))]
#[tauri::command]
pub fn autostart_set(_enabled: bool) -> Result<(), String> {
    Err("автозапуск доступен только в windows".into())
}
