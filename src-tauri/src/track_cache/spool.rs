// spool буфера chunked-потока: короткий слот только для выбора памяти или
// файла, позиционные чтение и запись идут без общего лока метаданных

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

static SPOOL_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) struct Spool {
    threshold: u64,
    // слот держится только на выбор хранилища или memcpy, не на дисковый I/O
    slot: Mutex<Slot>,
    // перенос на диск эксклюзивен, обычные позиционные записи в файл идут параллельно
    write_gate: RwLock<()>,
}

enum Slot {
    Memory(Vec<u8>),
    File(Arc<SpoolFile>),
}

struct SpoolFile {
    file: Option<File>,
    path: PathBuf,
    // постоянный частичный кэш переживает поток: файл удаляет только его владелец
    remove_on_drop: bool,
}

impl Drop for SpoolFile {
    fn drop(&mut self) {
        // сначала закрываем файл, иначе windows не даст его удалить
        let _ = self.file.take();
        if self.remove_on_drop {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Spool {
    pub(crate) fn new(capacity: usize, threshold: u64) -> Self {
        Self {
            threshold,
            slot: Mutex::new(Slot::Memory(Vec::with_capacity(capacity))),
            write_gate: RwLock::new(()),
        }
    }

    // файл на постоянном пути: сразу на диске, без удаления на последнем Arc
    pub(crate) fn persistent(path: &std::path::Path, truncate: bool) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(truncate)
            .open(path)?;
        Ok(Self {
            threshold: 0,
            slot: Mutex::new(Slot::File(Arc::new(SpoolFile {
                file: Some(file),
                path: path.to_path_buf(),
                remove_on_drop: false,
            }))),
            write_gate: RwLock::new(()),
        })
    }

    // сброс данных на диск перед публикацией манифеста
    pub(crate) fn sync(&self) -> io::Result<()> {
        let file = {
            let slot = lock(&self.slot);
            match &*slot {
                Slot::Memory(_) => return Ok(()),
                Slot::File(file) => Arc::clone(file),
            }
        };
        let handle = file.file.as_ref().expect("spool file is open");
        handle.sync_data()
    }

    // обрезаем хвост прерванной записи после восстановления манифеста
    pub(crate) fn set_len(&self, len: u64) -> io::Result<()> {
        let file = {
            let slot = lock(&self.slot);
            match &*slot {
                Slot::Memory(_) => return Ok(()),
                Slot::File(file) => Arc::clone(file),
            }
        };
        let handle = file.file.as_ref().expect("spool file is open");
        handle.set_len(len)
    }

    pub(crate) fn read(&self, at: u64, out: &mut [u8]) -> io::Result<()> {
        if out.is_empty() {
            return Ok(());
        }
        let file = {
            let slot = lock(&self.slot);
            match &*slot {
                Slot::Memory(data) => {
                    let start = usize::try_from(at)
                        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "spool: offset"))?;
                    let end = start
                        .checked_add(out.len())
                        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "spool: range"))?;
                    let source = data.get(start..end).ok_or_else(|| {
                        io::Error::new(io::ErrorKind::UnexpectedEof, "spool: read past the end")
                    })?;
                    out.copy_from_slice(source);
                    return Ok(());
                }
                Slot::File(spool) => Arc::clone(spool),
            }
        };
        let handle = file.file.as_ref().expect("spool file is open");
        read_exact_at(handle, out, at)
    }

    // запись сначала попадает в хранилище и только потом Inner публикует диапазон
    pub(crate) fn write(&self, at: u64, bytes: &[u8]) -> io::Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        let end = at.checked_add(bytes.len() as u64).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "spool: write range overflow")
        })?;
        // перенос редкий: берём эксклюзивный лок только когда порог действительно пройден
        if self.spill_needed(end) {
            let _gate = self.write_gate.write().unwrap_or_else(|e| e.into_inner());
            self.spill_if_needed(end)?;
        }
        let _gate = self.write_gate.read().unwrap_or_else(|e| e.into_inner());
        let file = {
            let mut slot = lock(&self.slot);
            match &mut *slot {
                Slot::Memory(data) => {
                    let start = usize::try_from(at).map_err(|_| {
                        io::Error::new(io::ErrorKind::InvalidInput, "spool: offset")
                    })?;
                    let end = start.checked_add(bytes.len()).ok_or_else(|| {
                        io::Error::new(io::ErrorKind::InvalidInput, "spool: write range overflow")
                    })?;
                    if data.len() < end {
                        data.resize(end, 0);
                    }
                    data[start..end].copy_from_slice(bytes);
                    None
                }
                Slot::File(spool) => Some(Arc::clone(spool)),
            }
        };
        if let Some(file) = file {
            #[cfg(test)]
            test_write_delay();
            let handle = file.file.as_ref().expect("spool file is open");
            write_all_at(handle, bytes, at)?;
        }
        Ok(())
    }

    fn spill_needed(&self, end: u64) -> bool {
        let slot = lock(&self.slot);
        matches!(&*slot, Slot::Memory(data) if data.len() as u64 > self.threshold || end > self.threshold)
    }

    // перенос памяти на диск: читатели продолжают читать старую память, пока
    // копия пишется в файл; новые записи ждут на write_gate
    fn spill_if_needed(&self, end: u64) -> io::Result<()> {
        // shortcut: клон памяти до 32 МиБ под слотом, новые записи ждут write_gate;
        // вернуться к copy-on-write, если профиль покажет заметную паузу на memcpy
        let snapshot = {
            let slot = lock(&self.slot);
            match &*slot {
                Slot::Memory(data) if data.len() as u64 > self.threshold || end > self.threshold => {
                    Some(data.clone())
                }
                _ => None,
            }
        };
        let Some(data) = snapshot else {
            return Ok(());
        };
        let path = std::env::temp_dir().join(format!(
            "aether-chunked-{}-{}.part",
            std::process::id(),
            SPOOL_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let file = match OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
        {
            Ok(file) => file,
            Err(err) => {
                return Err(io::Error::new(
                    err.kind(),
                    format!("не удалось создать spool: {err}"),
                ));
            }
        };
        #[cfg(test)]
        test_write_delay();
        if let Err(err) = write_all_at(&file, &data, 0) {
            drop(file);
            let _ = std::fs::remove_file(&path);
            return Err(io::Error::new(
                err.kind(),
                format!("не удалось записать spool: {err}"),
            ));
        }
        let file = Arc::new(SpoolFile {
            file: Some(file),
            path,
            remove_on_drop: true,
        });
        let mut slot = lock(&self.slot);
        // подмена атомарная для читателей: они видят либо целую память, либо целый файл
        *slot = Slot::File(file);
        Ok(())
    }

    // сохраняем в файл батчами: без второй полной копии в куче и без долгого лока memory-слота
    pub(crate) fn copy_to_file(&self, len: u64, path: &std::path::Path) -> io::Result<()> {
        const BUFFER: usize = 256 * 1024;
        let mut file = File::create(path)?;
        let mut buf = vec![0u8; BUFFER];
        let mut offset = 0u64;
        while offset < len {
            let take = (len - offset).min(BUFFER as u64) as usize;
            self.read(offset, &mut buf[..take])?;
            file.write_all(&buf[..take])?;
            offset += take as u64;
        }
        file.flush()
    }

    // путь файла для проверок удаления temp на последнем владельце
    #[cfg(test)]
    pub(crate) fn file_path(&self) -> Option<PathBuf> {
        let slot = lock(&self.slot);
        match &*slot {
            Slot::File(file) => Some(file.path.clone()),
            Slot::Memory(_) => None,
        }
    }

    // полный снимок для проверок в тестах: рабочий путь кэша пишет файл батчами
    #[cfg(test)]
    pub(crate) fn to_vec(&self, len: u64) -> io::Result<Vec<u8>> {
        let len = usize::try_from(len)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "spool: length overflow"))?;
        let file = {
            let slot = lock(&self.slot);
            match &*slot {
                Slot::Memory(data) => {
                    let source = data.get(..len).ok_or_else(|| {
                        io::Error::new(io::ErrorKind::UnexpectedEof, "spool: snapshot past the end")
                    })?;
                    return Ok(source.to_vec());
                }
                Slot::File(spool) => Arc::clone(spool),
            }
        };
        let mut out = vec![0u8; len];
        let handle = file.file.as_ref().expect("spool file is open");
        read_exact_at(handle, &mut out, 0)?;
        Ok(out)
    }
}

#[cfg(test)]
static TEST_WRITE_DELAY_MS: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
static TEST_WRITE_ACTIVE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(test)]
fn test_write_delay() {
    let delay = TEST_WRITE_DELAY_MS.load(Ordering::Relaxed);
    if delay == 0 {
        return;
    }
    TEST_WRITE_ACTIVE.store(true, Ordering::SeqCst);
    std::thread::sleep(std::time::Duration::from_millis(delay));
    TEST_WRITE_ACTIVE.store(false, Ordering::SeqCst);
}

#[cfg(unix)]
fn read_exact_at(file: &File, out: &mut [u8], at: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    file.read_exact_at(out, at)
}

#[cfg(unix)]
fn write_all_at(file: &File, bytes: &[u8], at: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    file.write_all_at(bytes, at)
}

#[cfg(windows)]
fn read_exact_at(file: &File, out: &mut [u8], at: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    let mut done = 0;
    while done < out.len() {
        let read = file.seek_read(&mut out[done..], at + done as u64)?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "spool: read past the end",
            ));
        }
        done += read;
    }
    Ok(())
}

#[cfg(windows)]
fn write_all_at(file: &File, bytes: &[u8], at: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    let mut done = 0;
    while done < bytes.len() {
        let written = file.seek_write(&bytes[done..], at + done as u64)?;
        if written == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "spool: cannot write",
            ));
        }
        done += written;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn memory_write_spills_and_roundtrips_with_gap() {
        let spool = Spool::new(16, 1024);
        let first: Vec<u8> = (0..600).map(|i| (i % 251) as u8).collect();
        spool.write(0, &first).expect("memory write");
        let tail: Vec<u8> = (0..200).map(|i| (i % 97) as u8).collect();
        spool.write(1500, &tail).expect("file write after spill");
        let mut zero_gap = vec![0u8; 900];
        spool.read(600, &mut zero_gap).expect("gap read");
        assert!(zero_gap.iter().all(|byte| *byte == 0));
        let mut out = vec![0u8; first.len()];
        spool.read(0, &mut out).expect("old memory read");
        assert_eq!(out, first);
        let mut out = vec![0u8; tail.len()];
        spool.read(1500, &mut out).expect("file read");
        assert_eq!(out, tail);
        let snapshot = spool.to_vec(1700).expect("snapshot");
        assert_eq!(&snapshot[..600], &first[..]);
        assert_eq!(&snapshot[1500..], &tail[..]);

        // перезапись поверх уже файлового spool тоже позиционная и видна целиком
        let patch: Vec<u8> = (0..120).map(|i| (255 - i) as u8).collect();
        spool.write(100, &patch).expect("file patch");
        let mut out = vec![0u8; patch.len()];
        spool.read(100, &mut out).expect("patched read");
        assert_eq!(out, patch);
    }

    #[test]
    fn copy_to_file_streams_memory_and_disk_spool() {
        let path = std::env::temp_dir().join(format!(
            "aether-spool-copy-{}-{}.bin",
            std::process::id(),
            SPOOL_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let memory = Spool::new(16, 1024);
        memory.write(4, &[7u8; 8]).expect("memory write");
        memory.copy_to_file(12, &path).expect("memory copy");
        let copied = std::fs::read(&path).expect("memory copy readback");
        assert_eq!(&copied[..4], &[0u8; 4]);
        assert_eq!(&copied[4..], &[7u8; 8]);

        let spool = Spool::new(16, 1024);
        let first: Vec<u8> = (0..600).map(|i| (i % 251) as u8).collect();
        let tail: Vec<u8> = (0..200).map(|i| (i % 97) as u8).collect();
        spool.write(0, &first).expect("memory seed");
        spool.write(1500, &tail).expect("spill and tail");
        spool.copy_to_file(1700, &path).expect("disk copy");
        let copied = std::fs::read(&path).expect("disk copy readback");
        assert_eq!(&copied[..600], &first[..]);
        assert!(copied[600..1500].iter().all(|byte| *byte == 0));
        assert_eq!(&copied[1500..], &tail[..]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn concurrent_file_reads_while_writer_patches() {
        let spool = Arc::new(Spool::new(0, 16));
        let original: Vec<u8> = (0..8192).map(|i| (i % 251) as u8).collect();
        spool.write(0, &original).expect("initial file write");
        let writer = {
            let spool = Arc::clone(&spool);
            std::thread::spawn(move || {
                for round in 0..80u8 {
                    let bytes = vec![round.wrapping_add(1); 512];
                    let at = 8192 + u64::from(round) * 512;
                    spool.write(at, &bytes).expect("concurrent append");
                }
            })
        };
        let mut out = vec![0u8; original.len()];
        for _ in 0..200 {
            spool.read(0, &mut out).expect("concurrent read head");
            assert_eq!(out, original);
        }
        writer.join().expect("writer join");
        let expected_len = 8192 + 80 * 512;
        let snapshot = spool.to_vec(expected_len as u64).expect("final snapshot");
        assert_eq!(&snapshot[..8192], &original[..]);
        for round in 0..80u8 {
            let start = 8192 + usize::from(round) * 512;
            assert!(snapshot[start..start + 512]
                .iter()
                .all(|byte| *byte == round.wrapping_add(1)));
        }
    }

    // реальный порог 32 МиБ: большой буфер после переноса на диск читается целиком
    #[test]
    #[ignore]
    fn large_spill_keeps_length_and_bytes() {
        const MIB: usize = 1024 * 1024;
        let threshold = 32 * MIB as u64;
        let spool = Spool::new(0, threshold);
        let mut expected = Vec::with_capacity(40 * MIB);
        for chunk in 0..40usize {
            let data: Vec<u8> = (0..MIB)
                .map(|i| ((i * 31 + chunk * 17) % 251) as u8)
                .collect();
            spool.write((chunk * MIB) as u64, &data).expect("large chunk");
            expected.extend_from_slice(&data);
            if chunk == 32 {
                let mut probe = vec![0u8; 64 * 1024];
                let at = expected.len() - probe.len();
                spool.read(at as u64, &mut probe).expect("read during large spill");
                assert_eq!(probe, expected[at..]);
            }
        }
        let snapshot = spool.to_vec(expected.len() as u64).expect("large snapshot");
        assert_eq!(snapshot.len(), expected.len());
        assert!(snapshot == expected, "large spill changed bytes");
    }

    // после переноса на диск чтение файла тоже не ждет медленную запись
    #[test]
    #[ignore]
    fn slow_file_write_does_not_block_file_read() {
        let spool = Arc::new(Spool::new(0, 16));
        let original: Vec<u8> = (0..16_384).map(|i| (i % 251) as u8).collect();
        spool.write(0, &original).expect("disk seed");
        TEST_WRITE_DELAY_MS.store(150, Ordering::SeqCst);
        let writer = {
            let spool = Arc::clone(&spool);
            std::thread::spawn(move || {
                spool.write(0, &[0xe7u8; 1024]).expect("slow file patch");
            })
        };
        let started = Instant::now();
        while !TEST_WRITE_ACTIVE.load(Ordering::SeqCst) {
            assert!(started.elapsed() < Duration::from_secs(2), "writer did not start");
            std::thread::yield_now();
        }
        let mut out = vec![0u8; 8192];
        let before = Instant::now();
        spool.read(8192, &mut out).expect("file read during slow write");
        let elapsed = before.elapsed();
        assert_eq!(out, original[8192..]);
        writer.join().expect("writer join");
        TEST_WRITE_DELAY_MS.store(0, Ordering::SeqCst);
        let mut patch = vec![0u8; 1024];
        spool.read(0, &mut patch).expect("patched head");
        assert!(patch.iter().all(|byte| *byte == 0xe7));
        println!("file read during slow write: {elapsed:?}");
        assert!(elapsed < Duration::from_millis(50), "file read blocked for {elapsed:?}");
    }

    // обычные pwrite в файл идут параллельно, а не через общий write_gate
    #[test]
    #[ignore]
    fn slow_file_writes_do_not_serialize_each_other() {
        let spool = Arc::new(Spool::new(0, 16));
        spool.write(0, &vec![0u8; 8192]).expect("disk seed");
        TEST_WRITE_DELAY_MS.store(150, Ordering::SeqCst);
        let writer = {
            let spool = Arc::clone(&spool);
            std::thread::spawn(move || spool.write(8192, &[0x11u8; 1024]))
        };
        let started = Instant::now();
        while !TEST_WRITE_ACTIVE.load(Ordering::SeqCst) {
            assert!(started.elapsed() < Duration::from_secs(2), "writer did not start");
            std::thread::yield_now();
        }
        let before = Instant::now();
        spool.write(9216, &[0x22u8; 1024]).expect("parallel file write");
        let elapsed = before.elapsed();
        writer.join().expect("writer join").expect("first file write");
        TEST_WRITE_DELAY_MS.store(0, Ordering::SeqCst);
        assert!(elapsed < Duration::from_millis(260), "file writes serialized for {elapsed:?}");
        let mut tail = vec![0u8; 2048];
        spool.read(8192, &mut tail).expect("both writes visible");
        assert!(tail[..1024].iter().all(|byte| *byte == 0x11));
        assert!(tail[1024..].iter().all(|byte| *byte == 0x22));
    }

    // измерение задержки чтения во время медленной записи spool на диск
    #[test]
    #[ignore]
    fn slow_disk_write_does_not_block_memory_read() {
        let spool = Arc::new(Spool::new(0, 4096));
        let head = vec![0x5au8; 4096];
        spool.write(0, &head).expect("memory seed");
        TEST_WRITE_DELAY_MS.store(150, Ordering::SeqCst);
        let writer = {
            let spool = Arc::clone(&spool);
            std::thread::spawn(move || {
                spool.write(4096, &[0x3cu8; 1024]).expect("slow file write");
            })
        };
        let started = Instant::now();
        while !TEST_WRITE_ACTIVE.load(Ordering::SeqCst) {
            assert!(started.elapsed() < Duration::from_secs(2), "writer did not start");
            std::thread::yield_now();
        }
        let mut out = vec![0u8; head.len()];
        let before = Instant::now();
        spool.read(0, &mut out).expect("read while spilling");
        let elapsed = before.elapsed();
        assert_eq!(out, head);
        assert!(elapsed < Duration::from_millis(50), "read blocked for {elapsed:?}");
        writer.join().expect("writer join");
        TEST_WRITE_DELAY_MS.store(0, Ordering::SeqCst);
        let mut tail = vec![0u8; 1024];
        spool.read(4096, &mut tail).expect("read after spill");
        assert!(tail.iter().all(|byte| *byte == 0x3c));

        // для сравнения: чтение под тем же общим локом, что держит писатель
        let shared = Arc::new(Mutex::new(vec![0x5au8; 4096]));
        let shared_writer = Arc::clone(&shared);
        let writer = std::thread::spawn(move || {
            let mut guard = shared_writer.lock().unwrap_or_else(|e| e.into_inner());
            TEST_WRITE_ACTIVE.store(true, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(150));
            guard[0] = 0x11;
            drop(guard);
            TEST_WRITE_ACTIVE.store(false, Ordering::SeqCst);
        });
        while !TEST_WRITE_ACTIVE.load(Ordering::SeqCst) {
            std::thread::yield_now();
        }
        let before = Instant::now();
        let _ = shared.lock().unwrap_or_else(|e| e.into_inner()).len();
        let baseline = before.elapsed();
        writer.join().expect("baseline writer join");
        println!("read during slow write: new={elapsed:?}, serialized baseline={baseline:?}");
        assert!(baseline >= Duration::from_millis(100));
    }
}
