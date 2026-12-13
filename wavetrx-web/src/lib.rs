//! Thin WebAssembly layer over the WaveTrx library.
//!
//! All protocol work (tone generation, framing, FFT, start detection and the
//! resolver state machine) is done by the original `wavetrx` crate. This file
//! only moves samples between JavaScript and that code.

use std::time::Duration;

use wasm_bindgen::prelude::*;

use wavetrx::audio::spectrum::FourierMagnitude;
use wavetrx::audio::types::{AudioSpec, NormSamples, SampleEncoding};
use wavetrx::consts::{DefaultProfile, FastProfile, DB_THRESHOLD};
use wavetrx::protocol::profile::{Bits, Markers, Profile, Pulses, SizedPulses};
use wavetrx::protocol::rx::Receiver;
use wavetrx::protocol::tx::Transmitter;

#[wasm_bindgen(start)]
pub fn start() {
    console_error_panic_hook::set_once();
}

/// Tone and gap lengths, in microseconds, for each speed in the UI.
/// "fast" and "default" are the library's own profiles.
fn pulse_lengths(speed: &str) -> (Duration, Duration) {
    match speed {
        "turbo" => (Duration::from_micros(1_000), Duration::from_micros(0)),
        "fast" => (FastProfile::PULSE_LENGTH_US, FastProfile::PULSE_GAP_US),
        "default" => (
            DefaultProfile::PULSE_LENGTH_US,
            DefaultProfile::PULSE_GAP_US,
        ),
        "robust" => (Duration::from_micros(2_000), Duration::from_micros(2_000)),
        "slow" => (Duration::from_micros(4_000), Duration::from_micros(4_000)),
        // 12 ms tones and 4 ms gaps for range: the longer FFT window collects
        // less noise per bin (about +4.8 dB of margin over the original 4 ms
        // tones), and the longer gap lets room echo fade. 31 bit/s.
        "voice" => (Duration::from_micros(12_000), Duration::from_micros(4_000)),
        _ => (FastProfile::PULSE_LENGTH_US, FastProfile::PULSE_GAP_US),
    }
}

/// Frequencies as [LOW, NEXT, HIGH, START, END] in Hz.
///
/// Every speed uses DefaultProfile's 1-9 kHz plan, except "voice": phones
/// that put the microphone in voice-processing mode (iPhone Safari) low-pass
/// the input, so "voice" squeezes the same layout into 1-3 kHz. With 12 ms
/// tones the FFT bins are 83.3 Hz wide, so the tones are six bins apart and
/// each sits exactly on a bin (1000 Hz = bin 12, 1500 Hz = bin 18, ...).
fn frequency_plan(speed: &str) -> [f32; 5] {
    match speed {
        "voice" => [1_000.0, 1_500.0, 2_000.0, 2_500.0, 3_000.0],
        _ => [
            DefaultProfile::BIT_TONE_LOW,
            DefaultProfile::MARKER_TONE_NEXT,
            DefaultProfile::BIT_TONE_HIGH,
            DefaultProfile::MARKER_TONE_START,
            DefaultProfile::MARKER_TONE_END,
        ],
    }
}

fn make_profile(speed: &str) -> Profile {
    let (tone, gap) = pulse_lengths(speed);
    profile_from(frequency_plan(speed), tone, gap)
}

fn profile_from(freqs: [f32; 5], tone: Duration, gap: Duration) -> Profile {
    let [low, next, high, start, end] = freqs;
    let markers = Markers::new(start, end, next);
    let bits = Bits::new(high, low);
    Profile::new(markers, bits, Pulses::new(tone, gap))
}

/// DEV: checks a custom setup from the page (five frequencies in Hz as
/// LOW, NEXT, HIGH, START, END, and tone/gap lengths in microseconds).
fn custom_plan(
    sample_rate: u32,
    tone_us: u32,
    gap_us: u32,
    freqs: &[f32],
) -> Result<([f32; 5], Duration, Duration), JsError> {
    if freqs.len() != 5 {
        return Err(JsError::new(
            "need five frequencies: LOW, NEXT, HIGH, START, END",
        ));
    }
    let nyquist = sample_rate as f32 / 2.0;
    if freqs.iter().any(|f| !(*f > 0.0 && *f < nyquist)) {
        return Err(JsError::new(
            "every frequency must be above 0 Hz and below half the sample rate",
        ));
    }
    if tone_us < 500 {
        return Err(JsError::new("tone must be at least 0.5 ms"));
    }
    let plan = [freqs[0], freqs[1], freqs[2], freqs[3], freqs[4]];
    Ok((
        plan,
        Duration::from_micros(tone_us as u64),
        Duration::from_micros(gap_us as u64),
    ))
}

fn make_spec(sample_rate: u32) -> AudioSpec {
    AudioSpec::new(sample_rate, 32, 1, SampleEncoding::F32)
}

/// Tone length and gap length in microseconds, for the UI's timing.
#[wasm_bindgen]
pub fn pulse_timing(speed: &str) -> Vec<u32> {
    let (tone, gap) = pulse_lengths(speed);
    vec![tone.as_micros() as u32, gap.as_micros() as u32]
}

/// The five tone frequencies in Hz for a speed: LOW, NEXT, HIGH, START, END.
#[wasm_bindgen]
pub fn tone_frequencies(speed: &str) -> Vec<f32> {
    frequency_plan(speed).to_vec()
}

#[wasm_bindgen]
pub fn db_threshold() -> f32 {
    DB_THRESHOLD
}

#[wasm_bindgen]
pub struct WebTransmitter {
    tx: Transmitter,
}

#[wasm_bindgen]
impl WebTransmitter {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: u32, speed: &str) -> WebTransmitter {
        let profile = make_profile(speed);
        let spec = make_spec(sample_rate);
        WebTransmitter {
            tx: Transmitter::new(&profile, &spec),
        }
    }

    /// DEV: a transmitter for a custom setup (see `custom_plan`).
    pub fn custom(
        sample_rate: u32,
        tone_us: u32,
        gap_us: u32,
        freqs: Vec<f32>,
    ) -> Result<WebTransmitter, JsError> {
        let (plan, tone, gap) = custom_plan(sample_rate, tone_us, gap_us, &freqs)?;
        let profile = profile_from(plan, tone, gap);
        let spec = make_spec(sample_rate);
        Ok(WebTransmitter {
            tx: Transmitter::new(&profile, &spec),
        })
    }

    /// Text -> UTF-8 bytes -> one WaveTrx frame of f32 samples.
    pub fn encode(&self, text: &str) -> Result<Vec<f32>, JsError> {
        self.tx
            .create(text.as_bytes())
            .map_err(|e| JsError::new(&e.to_string()))
    }
}

#[wasm_bindgen]
pub struct WebReceiver {
    rx: Receiver,
    magnitude: FourierMagnitude,
    tone_size: usize,
    freqs: [f32; 5],
    levels: Vec<f32>,
}

#[wasm_bindgen]
impl WebReceiver {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: u32, speed: &str) -> WebReceiver {
        let profile = make_profile(speed);
        let spec = make_spec(sample_rate);
        let pulses: SizedPulses = profile.pulses.into_sized(&spec);
        WebReceiver {
            rx: Receiver::new(profile, spec),
            magnitude: FourierMagnitude::new(&pulses, &spec),
            tone_size: pulses.tone_size(),
            freqs: frequency_plan(speed),
            levels: vec![-120.0; 5],
        }
    }

    /// DEV: a receiver for a custom setup (see `custom_plan`).
    pub fn custom(
        sample_rate: u32,
        tone_us: u32,
        gap_us: u32,
        freqs: Vec<f32>,
    ) -> Result<WebReceiver, JsError> {
        let (plan, tone, gap) = custom_plan(sample_rate, tone_us, gap_us, &freqs)?;
        let profile = profile_from(plan, tone, gap);
        let spec = make_spec(sample_rate);
        let pulses: SizedPulses = profile.pulses.into_sized(&spec);
        Ok(WebReceiver {
            rx: Receiver::new(profile, spec),
            magnitude: FourierMagnitude::new(&pulses, &spec),
            tone_size: pulses.tone_size(),
            freqs: plan,
            levels: vec![-120.0; 5],
        })
    }

    /// Feed one chunk of microphone samples. Returns decoded text when a
    /// complete frame has arrived.
    pub fn push(&mut self, samples: &[f32]) -> Option<String> {
        if samples.is_empty() {
            return None;
        }

        // Input gain (web glue, not part of the protocol): phones hear each
        // other far quieter than a desktop loopback, and the library's noise
        // floor of 0.1 is absolute. Lift a quiet chunk toward full scale so
        // the floor acts relative to the signal. True silence is left alone.
        let peak = samples.iter().fold(0.0f32, |m, s| m.max(s.abs()));
        let gain = if peak > 0.004 {
            (0.9 / peak).min(40.0)
        } else {
            1.0
        };
        let mut chunk: Vec<f32> = samples.iter().map(|s| s * gain).collect();

        self.update_levels(&chunk);

        let mut norm = NormSamples::from_vec(std::mem::take(&mut chunk));
        self.rx.add_samples(&mut norm);

        // A call either locks onto START or reads ahead, so call a few times.
        let mut decoded: Option<String> = None;
        for _ in 0..3 {
            let was_locked: bool = self.rx.is_locked();
            if let Some(text) = self.rx.analyze_buffer() {
                decoded = Some(match decoded {
                    Some(prev) => prev + &text,
                    None => text,
                });
            }
            if !was_locked && !self.rx.is_locked() {
                break;
            }
        }
        decoded
    }

    /// Latest level in dB of LOW, NEXT, HIGH, START, END (for the lamps).
    pub fn levels(&self) -> Vec<f32> {
        self.levels.clone()
    }

    pub fn bits_received(&self) -> u32 {
        self.rx.bits_received() as u32
    }

    pub fn is_locked(&self) -> bool {
        self.rx.is_locked()
    }

    fn update_levels(&mut self, chunk: &[f32]) {
        if chunk.len() < self.tone_size || self.tone_size == 0 {
            return;
        }
        // Loudest tone window in this chunk, measured with the library's FFT.
        let freqs = self.freqs;
        let mut best = vec![-120.0f32; 5];
        let step = (self.tone_size / 2).max(1);
        let mut start = 0;
        while start + self.tone_size <= chunk.len() {
            let window = &chunk[start..start + self.tone_size];
            let levels = self.magnitude.get_magnitudes(window, &freqs);
            for (i, db) in levels.iter().enumerate() {
                if db.is_finite() && *db > best[i] {
                    best[i] = *db;
                }
            }
            start += step;
        }
        self.levels = best;
    }
}
