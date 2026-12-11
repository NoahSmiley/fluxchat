//! The push-to-talk sounds: a soft rising tick as a hold key opens the microphone, a soft falling
//! one as it closes it. Push to talk's press and push to mute's release play "on" (you're heard);
//! push to talk's release and push to mute's press play "off".
//!
//! Made the way the webview's call sounds are (src/lib/sounds.ts: a triangle tone that decays
//! exponentially), no file shipped for them. They play here rather than in the webview because
//! here they play in the engine's own mix: at once on the press, with no round trip through the
//! page, on the output device chosen for voice, and in the echo canceller's reference with the far
//! end, so on speakers the canceller takes them back out of the microphone that is opening.

use std::sync::{Arc, OnceLock};

use crate::RATE;

/// Which push-to-talk sound.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cue {
    /// The microphone opened: you're heard.
    On,
    /// It closed.
    Off,
}

/// The tick: its length, its peak (linear; the webview's mute sound peaks at 0.08), its attack,
/// and the two ends of its glide.
const LENGTH_S: f32 = 0.05;
const PEAK: f32 = 0.06;
const ATTACK_S: f32 = 0.003;
const LOW_HZ: f32 = 620.0;
const HIGH_HZ: f32 = 930.0;

impl Cue {
    /// The sound a hold key's change of the gate plays: one that opened it "on", one that closed
    /// it "off", and nothing when it stayed as it was (a repeat, the other source's report of the
    /// same press, push to talk pressed while muted).
    pub fn for_change(was_sending: bool, sending: bool) -> Option<Self> {
        match (was_sending, sending) {
            (false, true) => Some(Self::On),
            (true, false) => Some(Self::Off),
            _ => None,
        }
    }

    /// The sound at 48 kHz, mono, made the first time it is asked for.
    pub fn samples(self) -> Arc<[f32]> {
        static ON: OnceLock<Arc<[f32]>> = OnceLock::new();
        static OFF: OnceLock<Arc<[f32]>> = OnceLock::new();
        match self {
            Self::On => ON.get_or_init(|| tick(LOW_HZ, HIGH_HZ)).clone(),
            Self::Off => OFF.get_or_init(|| tick(HIGH_HZ, LOW_HZ)).clone(),
        }
    }
}

/// A triangle tone gliding from `from` to `to` Hz, up to its peak in a few milliseconds (no click)
/// and down by 60 dB at its end.
fn tick(from: f32, to: f32) -> Arc<[f32]> {
    let rate = RATE as f32;
    let n = (LENGTH_S * rate) as usize;
    let attack = ATTACK_S * rate;
    let mut phase = 0.0f32;
    (0..n)
        .map(|i| {
            let t = i as f32 / n as f32;
            phase = (phase + from * (to / from).powf(t) / rate).fract();
            let triangle = 1.0 - 4.0 * (phase - 0.5).abs();
            let envelope = (i as f32 / attack).min(1.0) * 0.001f32.powf(t);
            PEAK * triangle * envelope
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Push to talk's press and push to mute's release open the gate; the other two close it.
    #[test]
    fn opening_plays_on_and_closing_plays_off() {
        assert_eq!(Cue::for_change(false, true), Some(Cue::On));
        assert_eq!(Cue::for_change(true, false), Some(Cue::Off));
        assert_eq!(Cue::for_change(true, true), None);
        assert_eq!(Cue::for_change(false, false), None);
    }

    /// The frequency the tone crosses zero at, over a stretch: about where its glide is there.
    fn pitch(samples: &[f32]) -> f32 {
        let crossings = samples
            .windows(2)
            .filter(|w| (w[0] < 0.0) != (w[1] < 0.0))
            .count();
        crossings as f32 / 2.0 / (samples.len() as f32 / RATE as f32)
    }

    /// Very short and quiet, soft at both ends; "on" rises and "off" falls.
    #[test]
    fn soft_short_ticks_one_rising_one_falling() {
        for cue in [Cue::On, Cue::Off] {
            let s = cue.samples();
            assert_eq!(s.len(), RATE as usize / 20, "50 ms");
            let peak = s.iter().fold(0.0f32, |m, v| m.max(v.abs()));
            assert!(peak > 0.025 && peak <= PEAK, "{cue:?} peaks at {peak}");
            assert!(s[0].abs() < 1e-3, "no click going on");
            assert!(s[s.len() - 1].abs() < PEAK * 0.002, "faded out");
            assert!(Arc::ptr_eq(&s, &cue.samples()), "made once");
        }
        let (on, off) = (Cue::On.samples(), Cue::Off.samples());
        let quarter = on.len() / 4;
        assert!(
            pitch(&on[..quarter]) < pitch(&on[3 * quarter..]),
            "on rises"
        );
        assert!(
            pitch(&off[..quarter]) > pitch(&off[3 * quarter..]),
            "off falls"
        );
    }
}
