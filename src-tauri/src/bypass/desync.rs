// user-space фрагментация первого TLS ClientHello: режем SNI между валидными
// TLS record или TCP-сегментами, дальше поток идёт как есть. без драйверов и админа.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::time::Sleep;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DesyncStrategy {
    Auto,
    TlsRecordSplit,
    TlsRecordMicro,
    TlsSniMultiRecord,
    SplitSni,
    Split1Byte,
    Disabled,
}

impl DesyncStrategy {
    // порядок из которого auto выбирает победителя; direct в авто не входит:
    // проба HEAD проходит и без фрагментации, а реальный трафик wreq без неё режется
    pub fn probe_candidates() -> &'static [DesyncStrategy] {
        &[
            DesyncStrategy::TlsSniMultiRecord,
            DesyncStrategy::TlsRecordSplit,
            DesyncStrategy::TlsRecordMicro,
            DesyncStrategy::SplitSni,
            DesyncStrategy::Split1Byte,
        ]
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::TlsRecordSplit => "tls record split",
            Self::TlsRecordMicro => "tls record micro",
            Self::TlsSniMultiRecord => "tls sni multi record",
            Self::SplitSni => "tcp split sni",
            Self::Split1Byte => "tcp split 1 byte",
            Self::Disabled => "direct",
        }
    }

    pub fn from_title(title: &str) -> Option<Self> {
        match title {
            "tls record split" => Some(Self::TlsRecordSplit),
            "tls record micro" => Some(Self::TlsRecordMicro),
            "tls sni multi record" => Some(Self::TlsSniMultiRecord),
            "tcp split sni" => Some(Self::SplitSni),
            "tcp split 1 byte" => Some(Self::Split1Byte),
            "direct" => Some(Self::Disabled),
            _ => None,
        }
    }
}

// ищем диапазон hostname в extension server_name (0x0000)
pub fn find_sni_range(buf: &[u8]) -> Option<(usize, usize)> {
    if buf.len() < 44 || buf[0] != 0x16 || buf[1] != 0x03 || buf[5] != 0x01 {
        return None;
    }
    let mut pos = 5 + 4 + 2 + 32;
    if pos >= buf.len() {
        return None;
    }
    let sid_len = buf[pos] as usize;
    pos += 1 + sid_len;
    if pos + 2 > buf.len() {
        return None;
    }
    let cs_len = u16::from_be_bytes([buf[pos], buf[pos + 1]]) as usize;
    pos += 2 + cs_len;
    if pos + 1 > buf.len() {
        return None;
    }
    let comp_len = buf[pos] as usize;
    pos += 1 + comp_len;
    if pos + 2 > buf.len() {
        return None;
    }
    let ext_total = u16::from_be_bytes([buf[pos], buf[pos + 1]]) as usize;
    pos += 2;
    let ext_end = (pos + ext_total).min(buf.len());
    while pos + 4 <= ext_end {
        let ext_type = u16::from_be_bytes([buf[pos], buf[pos + 1]]);
        let ext_len = u16::from_be_bytes([buf[pos + 2], buf[pos + 3]]) as usize;
        let data_start = pos + 4;
        let data_end = (data_start + ext_len).min(ext_end);
        if ext_type == 0x0000 && data_start + 5 <= data_end {
            let name_len = u16::from_be_bytes([buf[data_start + 3], buf[data_start + 4]]) as usize;
            let host_start = data_start + 5;
            let host_end = (host_start + name_len).min(data_end);
            if host_end > host_start + 2 {
                return Some((host_start, host_end));
            }
        }
        pos = data_end;
    }
    None
}

// режем payload одного ClientHello на несколько корректных TLS record
pub fn split_tls_records(buf: &[u8], payload_cuts: &[usize]) -> Option<Vec<Vec<u8>>> {
    if buf.len() < 10 || buf[0] != 0x16 || buf[1] != 0x03 || buf[5] != 0x01 {
        return None;
    }
    let rec_len = u16::from_be_bytes([buf[3], buf[4]]) as usize;
    if 5 + rec_len > buf.len() || rec_len < 8 {
        return None;
    }
    let ver = [buf[1], buf[2]];
    let payload = &buf[5..5 + rec_len];
    let trailing = &buf[5 + rec_len..];
    let mut cuts: Vec<usize> = payload_cuts
        .iter()
        .copied()
        .filter(|&c| c > 0 && c < payload.len())
        .collect();
    cuts.sort_unstable();
    cuts.dedup();
    if cuts.is_empty() {
        return None;
    }
    let mut records = Vec::with_capacity(cuts.len() + 2);
    let mut start = 0usize;
    for cut in cuts {
        let part = &payload[start..cut];
        let mut rec = Vec::with_capacity(5 + part.len());
        rec.push(0x16);
        rec.push(ver[0]);
        rec.push(ver[1]);
        rec.extend_from_slice(&(part.len() as u16).to_be_bytes());
        rec.extend_from_slice(part);
        records.push(rec);
        start = cut;
    }
    if start < payload.len() {
        let part = &payload[start..];
        let mut rec = Vec::with_capacity(5 + part.len());
        rec.push(0x16);
        rec.push(ver[0]);
        rec.push(ver[1]);
        rec.extend_from_slice(&(part.len() as u16).to_be_bytes());
        rec.extend_from_slice(part);
        records.push(rec);
    }
    if !trailing.is_empty() {
        records.push(trailing.to_vec());
    }
    Some(records)
}

fn raw_split(buf: &[u8], cuts: &[usize]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut start = 0usize;
    for &c in cuts {
        if c > start && c < buf.len() {
            out.push(buf[start..c].to_vec());
            start = c;
        }
    }
    if start < buf.len() {
        out.push(buf[start..].to_vec());
    }
    out
}

// None значит не трогать поток (не ClientHello или стратегия выключена)
pub fn build_chunks(buf: &[u8], strategy: DesyncStrategy) -> Option<(Vec<Vec<u8>>, Duration)> {
    if buf.len() <= 8 || buf[0] != 0x16 || buf[1] != 0x03 {
        return None;
    }
    let sni = find_sni_range(buf);
    let mid = match sni {
        Some((s, e)) => s + (e - s) / 2,
        None => (buf.len() / 2).max(16).min(buf.len() - 1),
    };
    let mid_rel = mid.saturating_sub(5).max(4);
    match strategy {
        DesyncStrategy::Disabled | DesyncStrategy::Auto => None,
        DesyncStrategy::TlsRecordSplit => {
            let recs = split_tls_records(buf, &[mid_rel])?;
            Some((recs, Duration::from_millis(14)))
        }
        DesyncStrategy::TlsRecordMicro => {
            let recs = split_tls_records(buf, &[1, 6, mid_rel])?;
            Some((recs, Duration::from_millis(8)))
        }
        DesyncStrategy::TlsSniMultiRecord => {
            let mut cuts = vec![1usize];
            match sni {
                Some((hs, he)) => {
                    let start = hs.saturating_sub(5).max(2);
                    let end = he.saturating_sub(5).max(start + 1);
                    let span = end.saturating_sub(start);
                    cuts.push(start);
                    if span >= 4 {
                        cuts.push(start + span / 3);
                        cuts.push(start + span * 2 / 3);
                    } else if span >= 2 {
                        cuts.push(start + span / 2);
                    }
                    cuts.push(end);
                }
                None => {
                    cuts.push(6);
                    cuts.push(mid_rel);
                }
            }
            let recs = split_tls_records(buf, &cuts)?;
            Some((recs, Duration::from_millis(5)))
        }
        DesyncStrategy::SplitSni => {
            let c1 = 2usize.min(buf.len() - 1);
            let c2 = mid.clamp(c1 + 1, buf.len() - 1);
            Some((raw_split(buf, &[c1, c2]), Duration::from_millis(20)))
        }
        DesyncStrategy::Split1Byte => {
            let c1 = 1usize;
            let c2 = mid.clamp(c1 + 1, buf.len() - 1);
            Some((raw_split(buf, &[c1, c2]), Duration::from_millis(25)))
        }
    }
}

enum State {
    Pending,
    Draining {
        chunks: Vec<Vec<u8>>,
        idx: usize,
        off: usize,
        total: usize,
        delay: Duration,
        sleep: Option<Pin<Box<Sleep>>>,
    },
    Passthrough,
}

// обёртка над tcp: первую запись (ClientHello) отправляем частями с паузами
pub struct DesyncTcpStream {
    inner: TcpStream,
    strategy: DesyncStrategy,
    state: State,
}

impl DesyncTcpStream {
    pub fn new(inner: TcpStream, strategy: DesyncStrategy) -> Self {
        let _ = inner.set_nodelay(true);
        let state = if matches!(strategy, DesyncStrategy::Disabled | DesyncStrategy::Auto) {
            State::Passthrough
        } else {
            State::Pending
        };
        Self { inner, strategy, state }
    }

    pub fn peer_addr(&self) -> std::io::Result<std::net::SocketAddr> {
        self.inner.peer_addr()
    }

    pub fn strategy(&self) -> DesyncStrategy {
        self.strategy
    }

    fn poll_drain(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<usize>> {
        loop {
            let (chunks, idx, off, total, delay, sleep) = match &mut self.state {
                State::Draining { chunks, idx, off, total, delay, sleep } => {
                    (chunks, idx, off, total, delay, sleep)
                }
                _ => return Poll::Ready(Ok(0)),
            };
            if *idx >= chunks.len() {
                let total = *total;
                self.state = State::Passthrough;
                return Poll::Ready(Ok(total));
            }
            // пауза только между чанками, перед первым не ждём
            if *idx > 0 && *off == 0 {
                if sleep.is_none() {
                    *sleep = Some(Box::pin(tokio::time::sleep(*delay)));
                }
                let ready = match sleep.as_mut() {
                    Some(s) => s.as_mut().poll(cx).is_ready(),
                    None => true,
                };
                if !ready {
                    return Poll::Pending;
                }
                *sleep = None;
            }
            match Pin::new(&mut self.inner).poll_write(cx, &chunks[*idx][*off..]) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(e)) => {
                    self.state = State::Passthrough;
                    return Poll::Ready(Err(e));
                }
                Poll::Ready(Ok(0)) => {
                    self.state = State::Passthrough;
                    return Poll::Ready(Err(io::ErrorKind::WriteZero.into()));
                }
                Poll::Ready(Ok(n)) => {
                    *off += n;
                    if *off >= chunks[*idx].len() {
                        *idx += 1;
                        *off = 0;
                    }
                }
            }
        }
    }
}

impl AsyncRead for DesyncTcpStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for DesyncTcpStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match &self.state {
            State::Passthrough => Pin::new(&mut self.inner).poll_write(cx, buf),
            State::Draining { .. } => self.poll_drain(cx),
            State::Pending => {
                if buf.is_empty() {
                    return Pin::new(&mut self.inner).poll_write(cx, buf);
                }
                let strategy = self.strategy;
                match build_chunks(buf, strategy) {
                    Some((chunks, delay)) => {
                        self.state = State::Draining {
                            chunks,
                            idx: 0,
                            off: 0,
                            total: buf.len(),
                            delay,
                            sleep: None,
                        };
                        self.poll_drain(cx)
                    }
                    None => {
                        self.state = State::Passthrough;
                        Pin::new(&mut self.inner).poll_write(cx, buf)
                    }
                }
            }
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if matches!(self.state, State::Draining { .. }) {
            match self.poll_drain(cx) {
                Poll::Ready(Ok(_)) => {}
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Pending => return Poll::Pending,
            }
        }
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if matches!(self.state, State::Draining { .. }) {
            match self.poll_drain(cx) {
                Poll::Ready(Ok(_)) => {}
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Pending => return Poll::Pending,
            }
        }
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

// сборка тестового ClientHello с настоящим SNI
#[cfg(test)]
pub fn test_client_hello(host: &str) -> Vec<u8> {
    let host = host.as_bytes();
    // session id пустой, cipher suites 2 байта, compression 1 байт
    let mut body = Vec::new();
    body.extend_from_slice(&[0x03, 0x03]); // version
    body.extend_from_slice(&[0u8; 32]); // random
    body.push(0); // session id len
    body.extend_from_slice(&[0x00, 0x02, 0x13, 0x01]); // cipher suites
    body.extend_from_slice(&[0x01, 0x00]); // compression
    let mut sni_ext = Vec::new();
    sni_ext.extend_from_slice(&((host.len() + 3) as u16).to_be_bytes());
    sni_ext.extend_from_slice(&((host.len() + 1) as u16).to_be_bytes());
    sni_ext.push(0);
    sni_ext.extend_from_slice(&(host.len() as u16).to_be_bytes());
    sni_ext.extend_from_slice(host);
    let mut exts = Vec::new();
    exts.extend_from_slice(&[0x00, 0x00]);
    exts.extend_from_slice(&(sni_ext.len() as u16).to_be_bytes());
    exts.extend_from_slice(&sni_ext);
    body.extend_from_slice(&(exts.len() as u16).to_be_bytes());
    body.extend_from_slice(&exts);
    let mut hs = Vec::new();
    hs.push(0x01);
    hs.extend_from_slice(&[(body.len() >> 16) as u8, (body.len() >> 8) as u8, body.len() as u8]);
    hs.extend_from_slice(&body);
    let mut rec = Vec::new();
    rec.extend_from_slice(&[0x16, 0x03, 0x01]);
    rec.extend_from_slice(&(hs.len() as u16).to_be_bytes());
    rec.extend_from_slice(&hs);
    rec
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn sni_found_inside_hello() {
        let hello = test_client_hello("api-v2.soundcloud.com");
        let (s, e) = find_sni_range(&hello).expect("sni");
        assert_eq!(&hello[s..e], b"api-v2.soundcloud.com");
    }

    #[test]
    fn record_split_keeps_handshake_bytes() {
        let hello = test_client_hello("cf-hls-media.sndcdn.com");
        let recs = split_tls_records(&hello, &[10, 30]).expect("split");
        assert!(recs.len() >= 3);
        let mut payload = Vec::new();
        for r in &recs {
            assert_eq!(r[0], 0x16);
            let len = u16::from_be_bytes([r[3], r[4]]) as usize;
            payload.extend_from_slice(&r[5..5 + len]);
        }
        assert_eq!(&payload[..], &hello[5..]);
    }

    #[test]
    fn disabled_is_passthrough() {
        let hello = test_client_hello("api-v2.soundcloud.com");
        assert!(build_chunks(&hello, DesyncStrategy::Disabled).is_none());
        let (chunks, _) = build_chunks(&hello, DesyncStrategy::TlsRecordSplit).expect("chunks");
        assert!(chunks.len() >= 2);
    }

    #[tokio::test]
    async fn stream_sends_all_bytes() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.expect("accept");
            let mut buf = vec![0u8; 256];
            let n = s.read(&mut buf).await.expect("read");
            buf.truncate(n);
            buf
        });
        let tcp = TcpStream::connect(addr).await.expect("connect");
        let mut stream = DesyncTcpStream::new(tcp, DesyncStrategy::TlsRecordSplit);
        let hello = test_client_hello("api-v2.soundcloud.com");
        stream.write_all(&hello).await.expect("write");
        stream.flush().await.expect("flush");
        let got = server.await.expect("join");
        assert_eq!(got, hello);
    }
}
