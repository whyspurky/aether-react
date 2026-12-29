// измерение громкости по ITU-R BS.1770-4: K-weighting, гейтинг 400 мс блоками
// и true peak через 4x oversampling

use serde::{Deserialize, Serialize};

// версия схемы: если меняем формулы, старые замеры в sidecar пересчитываются
pub const LOUDNESS_VERSION: u8 = 1;

pub const DEFAULT_TARGET_LUFS: f32 = -14.0;
pub const TRUE_PEAK_CEILING_DBTP: f32 = -2.0;
pub const MAX_GAIN_DB: f32 = 12.0;
pub const MIN_TARGET_LUFS: f32 = -18.0;
pub const MAX_TARGET_LUFS: f32 = -9.0;
// пик неизвестен: громкость назвал сервис, замер файла не делался. значение
// обязано быть конечным, иначе замер не сериализуется в sidecar
pub const PEAK_UNKNOWN: f32 = 100.0;

// 400 мс окно из блоков по 100 мс
const STEP_MS: usize = 100;
pub const WINDOW_BLOCKS: usize = 4;
const ABS_GATE_LUFS: f64 = -70.0;
// относительный гейт: на 10 LU ниже незагейченного среднего
const REL_GATE_LU: f64 = 10.0;
// поправка из стандарта
const LUFS_OFFSET: f64 = -0.691;

// true peak: 4x oversampling, полифазный windowed-sinc
const TP_OVERSAMPLE: usize = 4;
const TP_TAPS: usize = 17;
// блок с пиком ниже этого значения не может упереться в потолок даже с максимальным бустом
const TP_CANDIDATE_DB: f32 = TRUE_PEAK_CEILING_DBTP - MAX_GAIN_DB - 1.5;
// между сэмплами пик выше образцового только рядом с локальными максимумами:
// интерполируем до четырех самых громких на блок, а не все 100 мс
const TP_MAXIMA: usize = 4;

// быстрый режим: три окна вместо всего трека
pub const FAST_WINDOW_SECS: f64 = 12.0;
// 12%, 50%, 88% длины: интро, середина и конец без самых краев
pub const FAST_WINDOW_START: [f64; 3] = [0.12, 0.5, 0.88];
// окна не видят пик между ними: запас, чтобы буст не перелетел потолок.
// потолок -2 dBTP оставляет 2 дБ на ошибку замера
pub const FAST_PEAK_MARGIN_DB: f32 = 1.0;
// короче этого окна не набрать: целиком честнее и не медленнее
pub const FAST_MIN_SECS: f64 = FAST_WINDOW_SECS * 4.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LoudnessMode {
    // весь трек, полная точность
    #[default]
    Accurate,
    // окна из начала, середины и конца
    Fast,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Loudness {
    pub lufs: f32,
    pub true_peak_dbtp: f32,
    #[serde(default)]
    pub version: u8,
}

impl Loudness {
    pub fn gain_db(&self, target_lufs: f32, ceiling_dbtp: f32) -> f32 {
        gain_db(self.lufs, self.true_peak_dbtp, target_lufs, ceiling_dbtp)
    }
}

// усиление по громкости, но не выше потолка true peak. пик может быть неизвестен
// (громкость назвал сам сервис): тогда ограничиваем только громкостью
pub fn gain_db(lufs: f32, true_peak_dbtp: f32, target_lufs: f32, ceiling_dbtp: f32) -> f32 {
    if !lufs.is_finite() {
        return 0.0;
    }
    let loudness_gain = target_lufs - lufs;
    let gain = match true_peak_dbtp < PEAK_UNKNOWN {
        true => loudness_gain.min(ceiling_dbtp - true_peak_dbtp),
        false => loudness_gain,
    };
    gain.clamp(-MAX_GAIN_DB, MAX_GAIN_DB)
}

pub fn db_to_milli(db: f32) -> u32 {
    let gain = 10f32.powf(db.clamp(-60.0, 24.0) / 20.0);
    (gain * 1000.0).round().clamp(0.0, u32::MAX as f32) as u32
}

#[derive(Clone, Copy, Default)]
struct BiquadState {
    x1: f32,
    x2: f32,
    y1: f32,
    y2: f32,
}

impl BiquadState {
    fn process(&mut self, coeffs: &Biquad, x: f32) -> f32 {
        let y = coeffs.b[0] * x + coeffs.b[1] * self.x1 + coeffs.b[2] * self.x2
            - coeffs.a[1] * self.y1
            - coeffs.a[2] * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = y;
        y
    }
}

#[derive(Clone, Copy)]
struct Biquad {
    b: [f32; 3],
    a: [f32; 3],
}

// коэффициенты K-weighting по формулам из BS.1770 (на 48 кГц совпадают с табличными)
fn k_weighting(sample_rate: f32) -> (Biquad, Biquad) {
    let fs = sample_rate.max(8000.0) as f64;

    // ступень 1: high shelf, 1681 Гц, +4 дБ
    let f0 = 1681.974450955533;
    let gain_db = 3.999843853973347;
    let q = 0.7071752369554196;
    let k = (std::f64::consts::PI * f0 / fs).tan();
    let vh = 10f64.powf(gain_db / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad {
        b: [
            ((vh + vb * k / q + k * k) / a0) as f32,
            (2.0 * (k * k - vh) / a0) as f32,
            ((vh - vb * k / q + k * k) / a0) as f32,
        ],
        a: [
            1.0,
            (2.0 * (k * k - 1.0) / a0) as f32,
            ((1.0 - k / q + k * k) / a0) as f32,
        ],
    };

    // ступень 2: RLB high-pass, 38 Гц
    let f0 = 38.13547087602444;
    let q = 0.5003270373238773;
    let k = (std::f64::consts::PI * f0 / fs).tan();
    let a0 = 1.0 + k / q + k * k;
    let highpass = Biquad {
        b: [1.0, -2.0, 1.0],
        a: [
            1.0,
            (2.0 * (k * k - 1.0) / a0) as f32,
            ((1.0 - k / q + k * k) / a0) as f32,
        ],
    };

    (shelf, highpass)
}

struct KWeighting {
    shelf: Biquad,
    highpass: Biquad,
    states: Vec<(BiquadState, BiquadState)>,
}

impl KWeighting {
    fn new(channels: usize, sample_rate: f32) -> Self {
        let (shelf, highpass) = k_weighting(sample_rate);
        Self {
            shelf,
            highpass,
            states: vec![(BiquadState::default(), BiquadState::default()); channels],
        }
    }

    fn process(&mut self, channel: usize, sample: f32) -> f32 {
        let (shelf, highpass) = &mut self.states[channel];
        let y = shelf.process(&self.shelf, sample);
        highpass.process(&self.highpass, y)
    }
}

// потоковый 4x oversampling: считаем максимум между сэмплами
struct TruePeak {
    phases: Vec<Vec<f32>>,
    // хвост прошлого блока, чтобы окно фильтра было непрерывным
    tails: Vec<Vec<f32>>,
    // буфер блока с хвостом, переиспользуется чтобы не аллоцировать
    scratch: Vec<Vec<f32>>,
    // сколько сэмплов уже прошло: до заполнения окна интерполяция врет на краю
    fed: Vec<usize>,
    peak: f32,
}

impl TruePeak {
    fn new(channels: usize) -> Self {
        Self {
            phases: build_phases(),
            tails: vec![vec![0.0; TP_TAPS]; channels],
            scratch: vec![Vec::with_capacity(TP_TAPS + 4096); channels],
            fed: vec![0; channels],
            peak: 0.0,
        }
    }

    // пик блока это нижняя граница: интерполяция уточняет ее только у самых
    // громких локальных максимумов, остальные сэмплы дали бы ту же цифру
    fn feed_block(&mut self, channel: usize, samples: &[f32], block_peak: f32) {
        let fed = self.fed[channel];
        self.fed[channel] = fed.saturating_add(samples.len());

        let mut peak = self.peak.max(block_peak);

        // интерполяция только там, где пик блока близко к потолку
        if block_peak >= candidate_gain() {
            let mut buffer = std::mem::take(&mut self.scratch[channel]);
            buffer.clear();
            buffer.extend_from_slice(&self.tails[channel]);
            buffer.extend_from_slice(samples);

            // окно фильтра должно целиком лежать в реальных сэмплах
            let skip = TP_TAPS.saturating_sub(fed);
            let start = TP_TAPS + skip;
            let [p0, p1, p2, p3] = &self.phases[..4] else {
                unreachable!()
            };
            for position in loudest_maxima(&buffer, start, block_peak) {
                let mut a0 = 0.0f32;
                let mut a1 = 0.0f32;
                let mut a2 = 0.0f32;
                let mut a3 = 0.0f32;
                // четыре фазы за один проход: одна загрузка сэмпла на четыре умножения
                for k in 0..TP_TAPS {
                    let value = buffer[position - k];
                    a0 += p0[k] * value;
                    a1 += p1[k] * value;
                    a2 += p2[k] * value;
                    a3 += p3[k] * value;
                }
                for value in [a0, a1, a2, a3] {
                    let magnitude = value.abs();
                    if magnitude > peak {
                        peak = magnitude;
                    }
                }
            }
            self.scratch[channel] = buffer;
        }

        self.peak = peak;
        if samples.len() >= TP_TAPS {
            let tail = &mut self.tails[channel];
            tail.copy_from_slice(&samples[samples.len() - TP_TAPS..]);
        } else {
            let tail = &mut self.tails[channel];
            tail.rotate_left(samples.len());
            tail[TP_TAPS - samples.len()..].copy_from_slice(samples);
        }
    }
}

// линейный порог, ниже которого блок не может упереться в потолок
fn candidate_gain() -> f32 {
    10f32.powf(TP_CANDIDATE_DB / 20.0)
}

// до TP_MAXIMA самых громких локальных максимумов блока: окно фильтра там, где
// между сэмплами возможен пик выше образцового
fn loudest_maxima(buffer: &[f32], start: usize, block_peak: f32) -> Vec<usize> {
    let floor = block_peak * 0.5;
    let mut best: Vec<(usize, f32)> = Vec::with_capacity(TP_MAXIMA);
    if buffer.len() < 2 || start + 1 >= buffer.len() {
        return Vec::new();
    }
    for index in start..buffer.len() - 1 {
        let value = buffer[index].abs();
        if value < floor {
            continue;
        }
        if value < buffer[index - 1].abs() || value < buffer[index + 1].abs() {
            continue;
        }
        if best.len() < TP_MAXIMA {
            best.push((index, value));
            continue;
        }
        // место в списке занимает только то, что громче самого слабого из отобранных
        let weakest = best
            .iter()
            .enumerate()
            .min_by(|a, b| a.1 .1.total_cmp(&b.1 .1))
            .map(|(slot, _)| slot)
            .unwrap_or(0);
        if value > best[weakest].1 {
            best[weakest] = (index, value);
        }
    }
    best.into_iter().map(|(index, _)| index).collect()
}

fn sinc(x: f32) -> f32 {
    if x.abs() < 1e-6 {
        1.0
    } else {
        let px = std::f32::consts::PI * x;
        px.sin() / px
    }
}

fn build_phases() -> Vec<Vec<f32>> {
    let center = (TP_TAPS - 1) as f32 / 2.0;
    let mut phases = Vec::with_capacity(TP_OVERSAMPLE);
    for phase in 0..TP_OVERSAMPLE {
        let offset = phase as f32 / TP_OVERSAMPLE as f32;
        let mut taps = Vec::with_capacity(TP_TAPS);
        let mut sum = 0.0f32;
        for tap in 0..TP_TAPS {
            let x = tap as f32 - center + offset;
            let n = tap as f32;
            let window = 0.42
                - 0.5 * (2.0 * std::f32::consts::PI * n / (TP_TAPS - 1) as f32).cos()
                + 0.08 * (4.0 * std::f32::consts::PI * n / (TP_TAPS - 1) as f32).cos();
            let value = sinc(x) * window;
            taps.push(value);
            sum += value;
        }
        let _ = sum;
        phases.push(taps);
    }
    phases
}

// инкрементальный проход: его можно кормить порциями прямо из источника,
// а накопленные блоки и фильтры переживают пересборку источника после seek
pub struct Incremental {
    channels: usize,
    sample_rate: u32,
    block_frames: usize,
    k_weighting: KWeighting,
    true_peak: TruePeak,
    sums: Vec<f64>,
    block_samples: Vec<Vec<f32>>,
    frames_in_block: usize,
    block_peak: f32,
    frame_channel: usize,
    ring: [f64; WINDOW_BLOCKS],
    ring_filled: usize,
    energies: Vec<f64>,
}

impl Incremental {
    pub fn new(channels: usize, sample_rate: u32) -> Option<Self> {
        let channels = channels.clamp(1, 8);
        if sample_rate < 8000 {
            return None;
        }
        let block_frames = (sample_rate as usize * STEP_MS / 1000).max(1);
        Some(Self {
            channels,
            sample_rate,
            block_frames,
            k_weighting: KWeighting::new(channels, sample_rate as f32),
            true_peak: TruePeak::new(channels),
            sums: vec![0f64; channels],
            block_samples: vec![Vec::with_capacity(block_frames); channels],
            frames_in_block: 0,
            block_peak: 0.0,
            frame_channel: 0,
            ring: [0f64; WINDOW_BLOCKS],
            ring_filled: 0,
            energies: Vec::new(),
        })
    }

    pub fn channels(&self) -> usize {
        self.channels
    }

    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    // true значит закрылся очередной блок 100 мс
    pub fn push(&mut self, sample: f32) -> bool {
        if !sample.is_finite() {
            return false;
        }
        let channel = self.frame_channel;
        let value = self.k_weighting.process(channel, sample);
        self.sums[channel] += (value as f64) * (value as f64);
        self.block_samples[channel].push(sample);
        self.block_peak = self.block_peak.max(sample.abs());

        self.frame_channel += 1;
        if self.frame_channel < self.channels {
            return false;
        }
        self.frame_channel = 0;
        self.frames_in_block += 1;

        if self.frames_in_block < self.block_frames {
            return false;
        }

        for (channel, samples) in self.block_samples.iter().enumerate() {
            self.true_peak.feed_block(channel, samples, self.block_peak);
        }

        let mean = self.sums.iter().map(|s| s / self.frames_in_block as f64).sum::<f64>();
        self.ring[self.ring_filled % WINDOW_BLOCKS] = mean;
        self.ring_filled += 1;
        if self.ring_filled >= WINDOW_BLOCKS {
            let energy = self.ring.iter().sum::<f64>() / WINDOW_BLOCKS as f64;
            self.energies.push(energy);
        }

        for slot in self.sums.iter_mut() {
            *slot = 0.0;
        }
        for buffer in self.block_samples.iter_mut() {
            buffer.clear();
        }
        self.block_peak = 0.0;
        self.frames_in_block = 0;
        true
    }

    // промежуточный или финальный замер по уже накопленным окнам
    pub fn snapshot(&self) -> Option<Loudness> {
        loudness_from_parts(&self.energies, self.true_peak.peak)
    }

    // energies копируются под локом, тяжёлый gating считается уже вне аудиоцепочки
    pub fn snapshot_parts(&self) -> Option<(Vec<f64>, f32)> {
        if self.energies.is_empty() {
            return None;
        }
        Some((self.energies.clone(), self.true_peak.peak))
    }

    fn into_pass(self) -> Option<Pass> {
        if self.energies.is_empty() {
            return None;
        }
        Some(Pass {
            energies: self.energies,
            peak: self.true_peak.peak,
        })
    }
}

// гейтинг и перевод пика в dB по снимку энергий; можно звать из blocking-задачи
pub fn loudness_from_parts(energies: &[f64], peak: f32) -> Option<Loudness> {
    let lufs = gated_lufs(energies)?;
    Some(Loudness {
        lufs,
        true_peak_dbtp: 20.0 * peak.max(1e-7).log10(),
        version: LOUDNESS_VERSION,
    })
}

// один проход по сэмплам: k-weighting и пик, гейтинг считается на склейке
pub struct Pass {
    // энергии блоков 400 мс
    energies: Vec<f64>,
    // пик прохода, линейный
    peak: f32,
}

// samples это чередование каналов, как отдаёт декодер
pub fn analyze_stream<I: Iterator<Item = f32>>(
    samples: I,
    channels: usize,
    sample_rate: u32,
) -> Option<Pass> {
    analyze_stream_while(samples, channels, sample_rate, || true)
}

// keep проверяется раз в 8192 сэмпла: отменённый фоновый замер не доигрывает трек до конца
pub fn analyze_stream_while<I, F>(
    samples: I,
    channels: usize,
    sample_rate: u32,
    mut keep: F,
) -> Option<Pass>
where
    I: Iterator<Item = f32>,
    F: FnMut() -> bool,
{
    let mut meter = Incremental::new(channels, sample_rate)?;
    for (index, sample) in samples.enumerate() {
        if index & 0x1fff == 0 && !keep() {
            return None;
        }
        meter.push(sample);
    }
    meter.into_pass()
}

// гейтинг: абсолютный -70 LUFS, затем относительный -10 LU от незагейченного среднего
fn gated_lufs(block_energies: &[f64]) -> Option<f32> {
    let loudness_of = |energy: f64| LUFS_OFFSET + 10.0 * energy.max(1e-12).log10();
    let above_abs: Vec<f64> = block_energies
        .iter()
        .copied()
        .filter(|energy| loudness_of(*energy) > ABS_GATE_LUFS)
        .collect();
    if above_abs.is_empty() {
        return None;
    }
    let abs_mean = above_abs.iter().sum::<f64>() / above_abs.len() as f64;
    let relative_gate = loudness_of(abs_mean) - REL_GATE_LU;
    let gated: Vec<f64> = above_abs
        .into_iter()
        .filter(|energy| loudness_of(*energy) > relative_gate)
        .collect();
    if gated.is_empty() {
        return None;
    }
    let gated_mean = gated.iter().sum::<f64>() / gated.len() as f64;
    Some(loudness_of(gated_mean) as f32)
}

// склейка проходов: гейтинг по всем блокам сразу, пик это максимум по окнам
pub fn combine(passes: &[Pass]) -> Option<Loudness> {
    let mut energies: Vec<f64> = Vec::new();
    let mut peak = 0.0f32;
    for pass in passes {
        energies.extend_from_slice(&pass.energies);
        peak = peak.max(pass.peak);
    }
    Some(Loudness {
        lufs: gated_lufs(&energies)?,
        true_peak_dbtp: 20.0 * peak.max(1e-7).log10(),
        version: LOUDNESS_VERSION,
    })
}

// полный замер одного потока
pub fn analyze<I: Iterator<Item = f32>>(
    samples: I,
    channels: usize,
    sample_rate: u32,
) -> Option<Loudness> {
    combine(&[analyze_stream(samples, channels, sample_rate)?])
}

#[cfg(test)]
mod tests {
    use super::*;

    const SR: u32 = 48_000;

    fn sine(amplitude: f32, frequency: f32, seconds: f32, channels: usize) -> Vec<f32> {
        let frames = (SR as f32 * seconds) as usize;
        let mut out = Vec::with_capacity(frames * channels);
        for frame in 0..frames {
            let phase = 2.0 * std::f32::consts::PI * frequency * frame as f32 / SR as f32;
            let value = amplitude * phase.sin();
            for _ in 0..channels {
                out.push(value);
            }
        }
        out
    }

    #[test]
    fn stereo_sine_reads_its_lufs() {
        // 997 гц, -23 dBFS на канал, стерео: эталон BS.1770 дает -23 LUFS
        let amplitude = 10f32.powf(-23.0 / 20.0);
        let samples = sine(amplitude, 997.0, 8.0, 2);
        let measured = analyze(samples.into_iter(), 2, SR).expect("measure");
        assert!(
            (measured.lufs + 23.0).abs() < 0.15,
            "lufs={}",
            measured.lufs
        );
    }

    #[test]
    fn mono_sine_reads_three_lu_lower() {
        // моно на -23 dBFS это -26 LUFS по сумме каналов
        let amplitude = 10f32.powf(-23.0 / 20.0);
        let samples = sine(amplitude, 997.0, 8.0, 1);
        let measured = analyze(samples.into_iter(), 1, SR).expect("measure");
        assert!(
            (measured.lufs + 26.0).abs() < 0.15,
            "lufs={}",
            measured.lufs
        );
    }

    #[test]
    fn silence_and_gaps_do_not_skew_loudness() {
        let amplitude = 10f32.powf(-23.0 / 20.0);
        let sine_part = sine(amplitude, 997.0, 20.0, 2);
        let silence: Vec<f32> = vec![0.0; SR as usize * 2 * 4];
        let mut both = silence.clone();
        both.extend(sine_part.iter().copied());
        both.extend(silence);
        let measured = analyze(both.into_iter(), 2, SR).expect("measure");
        let reference = analyze(sine_part.into_iter(), 2, SR).expect("measure");
        assert!(
            (measured.lufs - reference.lufs).abs() < 0.1,
            "{} vs {}",
            measured.lufs,
            reference.lufs
        );
    }

    #[test]
    fn short_signal_has_no_loudness() {
        let samples = sine(0.1, 997.0, 0.2, 2);
        assert!(analyze(samples.into_iter(), 2, SR).is_none());
    }

    #[test]
    fn true_peak_sees_inter_sample_peaks() {
        // косинус fs/4 со сдвигом 45 градусов: сэмплы по 0.707, реальный пик 1.0
        let mut samples = Vec::new();
        for frame in 0..SR as usize {
            let phase = std::f32::consts::FRAC_PI_2 * frame as f32 + std::f32::consts::FRAC_PI_4;
            let value = phase.cos();
            samples.push(value);
            samples.push(value);
        }
        let measured = analyze(samples.into_iter(), 2, SR).expect("measure");
        assert!(
            measured.true_peak_dbtp.abs() < 0.2,
            "dbtp={}",
            measured.true_peak_dbtp
        );
    }

    #[test]
    fn true_peak_of_plain_sine_matches_sample_peak() {
        let samples = sine(0.5, 1000.0, 2.0, 2);
        let measured = analyze(samples.into_iter(), 2, SR).expect("measure");
        let expected = 20.0 * 0.5f32.log10();
        assert!(
            (measured.true_peak_dbtp - expected).abs() < 0.2,
            "dbtp={} expected={}",
            measured.true_peak_dbtp,
            expected
        );
    }

    #[test]
    fn loudness_gain_respects_peak_ceiling() {
        // громкий по lufs, но пик уже у потолка: усиления быть не должно
        let gain = gain_db(-20.0, -2.0, -14.0, -2.0);
        assert!((gain - 0.0).abs() < 1e-6, "gain={gain}");

        // обычный трек: усиление по громкости
        let gain = gain_db(-20.0, -12.0, -14.0, -2.0);
        assert!((gain - 6.0).abs() < 1e-6, "gain={gain}");

        // очень тихий упирается в clamp
        let gain = gain_db(-40.0, -30.0, -14.0, -2.0);
        assert!((gain - MAX_GAIN_DB).abs() < 1e-6, "gain={gain}");
    }

    #[test]
    fn milli_round_trip() {
        for db in [-12.0f32, -6.0, 0.0, 3.0, 12.0] {
            let milli = db_to_milli(db);
            let back = 20.0 * (milli as f32 / 1000.0).log10();
            assert!((back - db).abs() < 0.01, "{db} -> {back}");
        }
    }

    #[test]
    fn k_weighting_coefficients_match_the_standard_at_48k() {
        let (shelf, highpass) = k_weighting(48_000.0);
        assert!((shelf.b[0] - 1.5351249).abs() < 1e-5, "{:?}", shelf.b);
        assert!((shelf.b[1] + 2.6916962).abs() < 1e-5, "{:?}", shelf.b);
        assert!((shelf.b[2] - 1.1983928).abs() < 1e-5, "{:?}", shelf.b);
        assert!((shelf.a[1] + 1.6906593).abs() < 1e-5, "{:?}", shelf.a);
        assert!((shelf.a[2] - 0.7324808).abs() < 1e-5, "{:?}", shelf.a);
        assert!((highpass.a[1] + 1.9900475).abs() < 1e-5, "{:?}", highpass.a);
        assert!((highpass.a[2] - 0.9900723).abs() < 1e-5, "{:?}", highpass.a);
    }

    // эталон: интерполяция каждого сэмпла, как было до оптимизации по максимумам
    fn full_true_peak_dbtp(samples: &[f32]) -> f32 {
        let phases = build_phases();
        let mut peak = 0.0f32;
        for index in TP_TAPS..samples.len() {
            peak = peak.max(samples[index].abs());
            for phase in &phases {
                let mut acc = 0.0f32;
                for k in 0..TP_TAPS {
                    acc += phase[k] * samples[index - k];
                }
                peak = peak.max(acc.abs());
            }
        }
        20.0 * peak.max(1e-7).log10()
    }

    #[test]
    fn true_peak_over_maxima_matches_full_oversampling() {
        // смесь синусов: межсэмпловый пик не совпадает с громким образцом
        let mut samples = Vec::new();
        for frame in 0..SR as usize * 2 {
            let t = frame as f32 / SR as f32;
            let value = 0.6 * (2.0 * std::f32::consts::PI * 997.0 * t).sin()
                + 0.3 * (2.0 * std::f32::consts::PI * 3103.0 * t).sin();
            samples.push(value);
            samples.push(value);
        }
        let measured = analyze(samples.clone().into_iter(), 2, SR).expect("measure");
        let reference = full_true_peak_dbtp(&samples);
        assert!(
            (measured.true_peak_dbtp - reference).abs() < 0.15,
            "dbtp={} reference={}",
            measured.true_peak_dbtp,
            reference
        );
    }

    #[test]
    fn combine_pools_windows_like_one_pass() {
        let amplitude = 10f32.powf(-20.0 / 20.0);
        let samples = sine(amplitude, 997.0, 18.0, 2);
        let full = analyze(samples.clone().into_iter(), 2, SR).expect("full");
        let frames = samples.len() / 2;
        let window = frames / 3 * 2;
        let passes: Vec<Pass> = samples
            .chunks(window)
            .filter_map(|chunk| analyze_stream(chunk.iter().copied(), 2, SR))
            .collect();
        assert_eq!(passes.len(), 3);
        let pooled = combine(&passes).expect("pooled");
        assert!(
            (pooled.lufs - full.lufs).abs() < 0.15,
            "pooled={} full={}",
            pooled.lufs,
            full.lufs
        );
        assert!(
            (pooled.true_peak_dbtp - full.true_peak_dbtp).abs() < 0.2,
            "pooled={} full={}",
            pooled.true_peak_dbtp,
            full.true_peak_dbtp
        );
    }

    #[test]
    fn incremental_snapshot_matches_one_pass_and_survives_split() {
        let amplitude = 10f32.powf(-20.0 / 20.0);
        let samples = sine(amplitude, 997.0, 8.0, 2);
        let full = analyze(samples.clone().into_iter(), 2, SR).expect("full");
        let mut meter = Incremental::new(2, SR).expect("meter");
        assert!(meter.snapshot().is_none());
        let half = samples.len() / 2;
        for (index, sample) in samples.iter().copied().enumerate() {
            if index == half {
                let partial = meter.snapshot().expect("partial");
                assert!(partial.lufs.is_finite());
                assert!(partial.true_peak_dbtp.is_finite());
            }
            meter.push(sample);
        }
        let snapped = meter.snapshot().expect("incremental");
        assert!((snapped.lufs - full.lufs).abs() < 1e-4);
        assert!((snapped.true_peak_dbtp - full.true_peak_dbtp).abs() < 1e-4);
        let (energies, peak) = meter.snapshot_parts().expect("parts");
        let from_parts = loudness_from_parts(&energies, peak).expect("parts measurement");
        assert_eq!(from_parts.lufs.to_bits(), snapped.lufs.to_bits());
        assert_eq!(from_parts.true_peak_dbtp.to_bits(), snapped.true_peak_dbtp.to_bits());
    }

    #[test]
    fn cancellable_stream_stops_between_check_batches() {
        let samples = sine(0.1, 997.0, 2.0, 2);
        let mut checks = 0;
        let pass = analyze_stream_while(samples.into_iter(), 2, SR, || {
            checks += 1;
            checks < 2
        });
        assert!(pass.is_none());
        assert_eq!(checks, 2, "проверка должна случаться раз в 8192 сэмпла");
    }

    #[test]
    fn incremental_waits_for_full_gating_window() {
        let amplitude = 10f32.powf(-23.0 / 20.0);
        let samples = sine(amplitude, 997.0, 0.5, 2);
        let mut meter = Incremental::new(2, SR).expect("meter");
        let frames_per_block = SR as usize / 10;
        for block in 0..4 {
            for sample in &samples[block * frames_per_block * 2..(block + 1) * frames_per_block * 2] {
                meter.push(*sample);
            }
            assert_eq!(meter.snapshot().is_some(), block == 3);
        }
    }
}
