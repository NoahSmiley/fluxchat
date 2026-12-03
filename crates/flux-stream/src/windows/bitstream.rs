//! Bitstream clean-up shared by the Windows encoders (Media Foundation and NVENC).
//!
//! Every access unit leaves the backend in one shape whichever encoder made it: Annex B with
//! 4-byte start codes (H.264, HEVC) or a temporal unit of OBUs that all carry their size field
//! (AV1); filler data stripped (hardware CBR pads with it, and on a network it is pure waste);
//! and a keyframe always carries its parameter sets (SPS/PPS, VPS/SPS/PPS, or the AV1 sequence
//! header), re-inserted from the last ones seen when an encoder leaves them out.
//!
//! Platform-free on purpose: `tests/windows_pure.rs` builds this file on every host so these
//! rules are tested without Windows.

use crate::Codec;

const START_CODE: [u8; 4] = [0, 0, 0, 1];

// H.264 NAL unit types (ITU-T H.264 table 7-1).
const H264_IDR: u8 = 5;
const H264_SPS: u8 = 7;
const H264_PPS: u8 = 8;
const H264_AUD: u8 = 9;
const H264_FILLER: u8 = 12;

// HEVC NAL unit types (ITU-T H.265 table 7-1).
const HEVC_IRAP_FIRST: u8 = 16; // BLA_W_LP
const HEVC_IRAP_LAST: u8 = 23; // RSV_IRAP_VCL23
const HEVC_VPS: u8 = 32;
const HEVC_SPS: u8 = 33;
const HEVC_PPS: u8 = 34;
const HEVC_AUD: u8 = 35;
const HEVC_FILLER: u8 = 38;

// AV1 OBU types (AV1 spec 6.2.2).
const OBU_SEQUENCE_HEADER: u8 = 1;
const OBU_TEMPORAL_DELIMITER: u8 = 2;
const OBU_FRAME_HEADER: u8 = 3;
const OBU_FRAME: u8 = 6;
const OBU_PADDING: u8 = 15;

/// Normalises one encoder's output, remembering its parameter sets between access units.
#[derive(Debug, Clone)]
pub(crate) struct Normalizer {
    codec: Codec,
    /// H.264/HEVC: the parameter-set NAL units (without start codes), in decoding order.
    /// AV1: the sequence header OBU (with its size field) as the single entry.
    params: Vec<Vec<u8>>,
}

/// One cleaned access unit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AccessUnit {
    pub data: Vec<u8>,
    /// True when the encoder flagged it or the bitstream itself says so (IDR / IRAP / AV1 key
    /// frame).
    pub keyframe: bool,
}

impl Normalizer {
    pub(crate) fn new(codec: Codec) -> Self {
        Self {
            codec,
            params: Vec::new(),
        }
    }

    /// Whether parameter sets are known (from `seed` or an earlier keyframe).
    #[cfg(test)]
    pub(crate) fn has_params(&self) -> bool {
        !self.params.is_empty()
    }

    /// Seeds the parameter sets from an encoder's out-of-band sequence header
    /// (`MF_MT_MPEG_SEQUENCE_HEADER`, NVENC's sequence parameter payload). Accepts Annex B, an
    /// avcC / hvcC configuration record, an av1C record, or raw OBUs. Unknown shapes are ignored.
    pub(crate) fn seed(&mut self, header: &[u8]) {
        let found = match self.codec {
            Codec::H264 => {
                parse_avcc_record(header).or_else(|| annex_b_param_sets(Codec::H264, header))
            }
            Codec::Hevc => {
                parse_hvcc_record(header).or_else(|| annex_b_param_sets(Codec::Hevc, header))
            }
            Codec::Av1 => av1_sequence_header(header).map(|obu| vec![obu]),
        };
        if let Some(sets) = found.filter(|s| !s.is_empty()) {
            self.params = sets;
        }
    }

    /// Cleans one access unit. `keyframe` is the encoder's own flag; the bitstream is checked too.
    pub(crate) fn process(&mut self, data: &[u8], keyframe: bool) -> AccessUnit {
        match self.codec {
            Codec::H264 | Codec::Hevc => self.process_nal(data, keyframe),
            Codec::Av1 => self.process_av1(data, keyframe),
        }
    }

    fn process_nal(&mut self, data: &[u8], flagged_key: bool) -> AccessUnit {
        let codec = self.codec;
        let nals: Vec<&[u8]> = if starts_with_start_code(data) {
            split_annex_b(data)
        } else if let Some(nals) = split_length_prefixed(data, 4) {
            nals
        } else {
            // Not a shape we understand: pass it through untouched rather than guess.
            return AccessUnit {
                data: data.to_vec(),
                keyframe: flagged_key,
            };
        };

        let mut keyframe = flagged_key;
        let mut au_params: Vec<&[u8]> = Vec::new();
        let mut kept: Vec<&[u8]> = Vec::with_capacity(nals.len());
        for nal in nals {
            if nal.is_empty() {
                continue;
            }
            let ty = nal_type(codec, nal);
            if is_filler(codec, ty) {
                continue;
            }
            if is_param_set(codec, ty) {
                au_params.push(nal);
            }
            if is_random_access(codec, ty) {
                keyframe = true;
            }
            kept.push(nal);
        }

        let complete = has_complete_params(codec, &au_params);
        if complete {
            self.params = au_params.iter().map(|n| n.to_vec()).collect();
        }

        let mut out = Vec::with_capacity(data.len() + 64);
        let mut inserted = complete || !keyframe || self.params.is_empty();
        for nal in kept {
            // An access unit delimiter stays first; parameter sets go right after it.
            if !inserted && !is_aud(codec, nal_type(codec, nal)) {
                for p in &self.params {
                    out.extend_from_slice(&START_CODE);
                    out.extend_from_slice(p);
                }
                inserted = true;
            }
            out.extend_from_slice(&START_CODE);
            out.extend_from_slice(nal);
        }
        AccessUnit {
            data: out,
            keyframe,
        }
    }

    fn process_av1(&mut self, data: &[u8], flagged_key: bool) -> AccessUnit {
        let Some(obus) = parse_obus(data) else {
            return AccessUnit {
                data: data.to_vec(),
                keyframe: flagged_key,
            };
        };
        let mut keyframe = flagged_key;
        let mut has_seq = false;
        for obu in &obus {
            match obu.obu_type {
                OBU_SEQUENCE_HEADER => {
                    has_seq = true;
                    self.params = vec![obu.with_size_field()];
                }
                OBU_FRAME | OBU_FRAME_HEADER if av1_is_key_frame(obu.payload) => keyframe = true,
                _ => {}
            }
        }

        let mut out = Vec::with_capacity(data.len() + 32);
        let mut inserted = has_seq || !keyframe || self.params.is_empty();
        for obu in &obus {
            if obu.obu_type == OBU_PADDING {
                continue;
            }
            // The sequence header follows the temporal delimiter, ahead of any frame data.
            if !inserted && obu.obu_type != OBU_TEMPORAL_DELIMITER {
                out.extend_from_slice(&self.params[0]);
                inserted = true;
            }
            out.extend_from_slice(&obu.with_size_field());
        }
        if !inserted {
            out.extend_from_slice(&self.params[0]);
        }
        AccessUnit {
            data: out,
            keyframe,
        }
    }
}

fn starts_with_start_code(data: &[u8]) -> bool {
    data.starts_with(&[0, 0, 1]) || data.starts_with(&[0, 0, 0, 1])
}

/// Splits an Annex B byte stream into NAL units (start codes and trailing zero bytes removed).
pub(crate) fn split_annex_b(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new(); // (start code position, payload position)
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push((i, i + 3));
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut nals = Vec::with_capacity(starts.len());
    for (k, &(_, begin)) in starts.iter().enumerate() {
        let mut end = starts.get(k + 1).map_or(data.len(), |&(sc, _)| sc);
        // A 4-byte start code's leading zero (and any trailing_zero_8bits) belongs to no NAL.
        while end > begin && data[end - 1] == 0 {
            end -= 1;
        }
        nals.push(&data[begin..end]);
    }
    nals
}

/// Splits length-prefixed NAL units (AVCC/HVCC sample format). `None` unless the lengths tile
/// the buffer exactly.
pub(crate) fn split_length_prefixed(data: &[u8], len_size: usize) -> Option<Vec<&[u8]>> {
    let mut nals = Vec::new();
    let mut i = 0;
    while i < data.len() {
        if i + len_size > data.len() {
            return None;
        }
        let len = data[i..i + len_size]
            .iter()
            .fold(0usize, |acc, &b| (acc << 8) | b as usize);
        i += len_size;
        if len == 0 || i + len > data.len() {
            return None;
        }
        nals.push(&data[i..i + len]);
        i += len;
    }
    (!nals.is_empty()).then_some(nals)
}

fn nal_type(codec: Codec, nal: &[u8]) -> u8 {
    match codec {
        Codec::H264 => nal[0] & 0x1f,
        _ => (nal[0] >> 1) & 0x3f,
    }
}

fn is_filler(codec: Codec, ty: u8) -> bool {
    match codec {
        Codec::H264 => ty == H264_FILLER,
        _ => ty == HEVC_FILLER,
    }
}

fn is_aud(codec: Codec, ty: u8) -> bool {
    match codec {
        Codec::H264 => ty == H264_AUD,
        _ => ty == HEVC_AUD,
    }
}

fn is_param_set(codec: Codec, ty: u8) -> bool {
    match codec {
        Codec::H264 => ty == H264_SPS || ty == H264_PPS,
        _ => (HEVC_VPS..=HEVC_PPS).contains(&ty),
    }
}

fn is_random_access(codec: Codec, ty: u8) -> bool {
    match codec {
        Codec::H264 => ty == H264_IDR,
        _ => (HEVC_IRAP_FIRST..=HEVC_IRAP_LAST).contains(&ty),
    }
}

fn has_complete_params(codec: Codec, sets: &[&[u8]]) -> bool {
    let has = |t: u8| sets.iter().any(|n| nal_type(codec, n) == t);
    match codec {
        Codec::H264 => has(H264_SPS) && has(H264_PPS),
        _ => has(HEVC_VPS) && has(HEVC_SPS) && has(HEVC_PPS),
    }
}

/// The parameter sets in an Annex B blob, if it holds a complete set.
fn annex_b_param_sets(codec: Codec, data: &[u8]) -> Option<Vec<Vec<u8>>> {
    if !starts_with_start_code(data) {
        return None;
    }
    let sets: Vec<&[u8]> = split_annex_b(data)
        .into_iter()
        .filter(|n| !n.is_empty() && is_param_set(codec, nal_type(codec, n)))
        .collect();
    has_complete_params(codec, &sets).then(|| sets.iter().map(|n| n.to_vec()).collect())
}

/// SPS and PPS from an AVCDecoderConfigurationRecord (ISO/IEC 14496-15 5.3.3.1).
fn parse_avcc_record(rec: &[u8]) -> Option<Vec<Vec<u8>>> {
    if rec.len() < 7 || rec[0] != 1 {
        return None;
    }
    let mut r = Reader::new(&rec[5..]);
    let mut sets = Vec::new();
    let num_sps = r.u8()? & 0x1f;
    for _ in 0..num_sps {
        let len = r.u16()? as usize;
        sets.push(r.bytes(len)?.to_vec());
    }
    let num_pps = r.u8()?;
    for _ in 0..num_pps {
        let len = r.u16()? as usize;
        sets.push(r.bytes(len)?.to_vec());
    }
    let refs: Vec<&[u8]> = sets.iter().map(Vec::as_slice).collect();
    has_complete_params(Codec::H264, &refs).then_some(sets)
}

/// VPS, SPS and PPS from an HEVCDecoderConfigurationRecord (ISO/IEC 14496-15 8.3.3.1).
fn parse_hvcc_record(rec: &[u8]) -> Option<Vec<Vec<u8>>> {
    if rec.len() < 23 || rec[0] != 1 {
        return None;
    }
    let mut r = Reader::new(&rec[22..]);
    let mut sets = Vec::new();
    let arrays = r.u8()?;
    for _ in 0..arrays {
        let _nal_type = r.u8()? & 0x3f;
        let count = r.u16()?;
        for _ in 0..count {
            let len = r.u16()? as usize;
            sets.push(r.bytes(len)?.to_vec());
        }
    }
    let refs: Vec<&[u8]> = sets.iter().map(Vec::as_slice).collect();
    if !has_complete_params(Codec::Hevc, &refs) {
        return None;
    }
    // Decoding order: VPS, SPS, PPS.
    sets.sort_by_key(|n| nal_type(Codec::Hevc, n));
    Some(sets)
}

/// The sequence header OBU (re-encoded with its size field) from an av1C record or raw OBUs.
fn av1_sequence_header(blob: &[u8]) -> Option<Vec<u8>> {
    // av1C: marker(1) version(7) = 0x81, three more bytes, then configOBUs.
    let obus = if blob.len() > 4 && blob[0] == 0x81 {
        &blob[4..]
    } else {
        blob
    };
    parse_obus(obus)?
        .into_iter()
        .find(|o| o.obu_type == OBU_SEQUENCE_HEADER)
        .map(|o| o.with_size_field())
}

/// One OBU borrowed from a temporal unit.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Obu<'a> {
    pub obu_type: u8,
    /// The header byte(s): obu_header and, when present, obu_extension_header.
    header: &'a [u8],
    pub payload: &'a [u8],
}

impl Obu<'_> {
    /// The OBU with `obu_has_size_field` set and its leb128 size, whatever it arrived with.
    fn with_size_field(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.header.len() + 8 + self.payload.len());
        out.push(self.header[0] | 0x02);
        out.extend_from_slice(&self.header[1..]);
        write_leb128(&mut out, self.payload.len() as u64);
        out.extend_from_slice(self.payload);
        out
    }
}

/// Parses a temporal unit into OBUs. An OBU without a size field runs to the end of the data
/// (only legal for the last one). `None` if the data isn't a well-formed OBU sequence.
pub(crate) fn parse_obus(data: &[u8]) -> Option<Vec<Obu<'_>>> {
    let mut obus = Vec::new();
    let mut i = 0;
    while i < data.len() {
        let h = data[i];
        if h & 0x80 != 0 {
            return None; // obu_forbidden_bit
        }
        let obu_type = (h >> 3) & 0x0f;
        let has_ext = h & 0x04 != 0;
        let has_size = h & 0x02 != 0;
        let header_len = if has_ext { 2 } else { 1 };
        if i + header_len > data.len() {
            return None;
        }
        let header = &data[i..i + header_len];
        i += header_len;
        let size = if has_size {
            let (size, used) = read_leb128(&data[i..])?;
            i += used;
            usize::try_from(size).ok()?
        } else {
            data.len() - i
        };
        if i + size > data.len() {
            return None;
        }
        obus.push(Obu {
            obu_type,
            header,
            payload: &data[i..i + size],
        });
        i += size;
    }
    (!obus.is_empty()).then_some(obus)
}

/// Whether a frame (header) OBU's uncompressed header starts a key frame:
/// `show_existing_frame` = 0 and `frame_type` = KEY_FRAME (0). Assumes the stream doesn't use
/// `reduced_still_picture_header`, which no real-time encoder emits.
fn av1_is_key_frame(payload: &[u8]) -> bool {
    payload
        .first()
        .is_some_and(|b| b & 0x80 == 0 && (b >> 5) & 0x03 == 0)
}

pub(crate) fn read_leb128(data: &[u8]) -> Option<(u64, usize)> {
    let mut value = 0u64;
    for (i, &byte) in data.iter().take(8).enumerate() {
        value |= u64::from(byte & 0x7f) << (7 * i);
        if byte & 0x80 == 0 {
            return Some((value, i + 1));
        }
    }
    None
}

pub(crate) fn write_leb128(out: &mut Vec<u8>, mut value: u64) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    fn u8(&mut self) -> Option<u8> {
        let b = *self.data.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }
    fn u16(&mut self) -> Option<u16> {
        Some(u16::from(self.u8()?) << 8 | u16::from(self.u8()?))
    }
    fn bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        let s = self.data.get(self.pos..self.pos + n)?;
        self.pos += n;
        Some(s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Minimal NAL units: only the header byte(s) matter here.
    const SPS: &[u8] = &[0x67, 0x64, 0x00, 0x28];
    const PPS: &[u8] = &[0x68, 0xee, 0x3c, 0x80];
    const IDR: &[u8] = &[0x65, 0x88, 0x84, 0x21]; // a NAL never ends in a zero byte
    const NON_IDR: &[u8] = &[0x41, 0x9a, 0x02];
    const AUD: &[u8] = &[0x09, 0xf0];
    const FILLER: &[u8] = &[0x0c, 0xff, 0xff, 0xff, 0x80];

    fn annex_b(nals: &[&[u8]], four: bool) -> Vec<u8> {
        let mut out = Vec::new();
        for n in nals {
            if four {
                out.push(0);
            }
            out.extend_from_slice(&[0, 0, 1]);
            out.extend_from_slice(n);
        }
        out
    }

    #[test]
    fn h264_filler_is_stripped_and_start_codes_normalised() {
        let mut n = Normalizer::new(Codec::H264);
        let au = n.process(&annex_b(&[NON_IDR, FILLER], false), false);
        assert_eq!(au.data, annex_b(&[NON_IDR], true));
        assert!(!au.keyframe);
    }

    #[test]
    fn h264_keyframe_gets_cached_params_after_its_aud() {
        let mut n = Normalizer::new(Codec::H264);
        // First keyframe carries its own SPS/PPS: passed through, and remembered.
        let first = n.process(&annex_b(&[SPS, PPS, IDR], true), true);
        assert_eq!(first.data, annex_b(&[SPS, PPS, IDR], true));
        // A later IDR without them (not even flagged by the encoder) gets them back.
        let later = n.process(&annex_b(&[AUD, IDR], true), false);
        assert!(later.keyframe);
        assert_eq!(later.data, annex_b(&[AUD, SPS, PPS, IDR], true));
        // Delta frames are left alone.
        let delta = n.process(&annex_b(&[AUD, NON_IDR], true), false);
        assert_eq!(delta.data, annex_b(&[AUD, NON_IDR], true));
    }

    #[test]
    fn h264_length_prefixed_input_becomes_annex_b() {
        let mut avcc = Vec::new();
        for nal in [SPS, PPS, IDR] {
            avcc.extend_from_slice(&(nal.len() as u32).to_be_bytes());
            avcc.extend_from_slice(nal);
        }
        let au = Normalizer::new(Codec::H264).process(&avcc, true);
        assert_eq!(au.data, annex_b(&[SPS, PPS, IDR], true));
    }

    #[test]
    fn h264_seed_from_avcc_record_and_annex_b() {
        let mut rec = vec![1, 0x64, 0x00, 0x28, 0xff, 0xe1];
        rec.extend_from_slice(&(SPS.len() as u16).to_be_bytes());
        rec.extend_from_slice(SPS);
        rec.push(1);
        rec.extend_from_slice(&(PPS.len() as u16).to_be_bytes());
        rec.extend_from_slice(PPS);
        let mut n = Normalizer::new(Codec::H264);
        n.seed(&rec);
        assert!(n.has_params());
        assert_eq!(
            n.process(&annex_b(&[IDR], true), true).data,
            annex_b(&[SPS, PPS, IDR], true)
        );

        let mut m = Normalizer::new(Codec::H264);
        m.seed(&annex_b(&[SPS, PPS], false));
        assert_eq!(
            m.process(&annex_b(&[IDR], true), true).data,
            annex_b(&[SPS, PPS, IDR], true)
        );

        let mut junk = Normalizer::new(Codec::H264);
        junk.seed(&[1, 2, 3]);
        assert!(!junk.has_params());
    }

    // HEVC NAL header: forbidden(1) type(6) layer(6) tid(3) -> two bytes.
    const VPS: &[u8] = &[0x40, 0x01, 0x0c];
    const HSPS: &[u8] = &[0x42, 0x01, 0x01];
    const HPPS: &[u8] = &[0x44, 0x01, 0xc1];
    const IDR_W_RADL: &[u8] = &[0x26, 0x01, 0xaf];
    const TRAIL_R: &[u8] = &[0x02, 0x01, 0xd0];
    const HFILLER: &[u8] = &[0x4c, 0x01, 0xff, 0x80];

    #[test]
    fn hevc_seed_from_hvcc_and_irap_detection() {
        let mut rec = vec![1u8; 22];
        rec.push(3);
        for (ty, nal) in [(34u8, HPPS), (32, VPS), (33, HSPS)] {
            rec.push(ty);
            rec.extend_from_slice(&1u16.to_be_bytes());
            rec.extend_from_slice(&(nal.len() as u16).to_be_bytes());
            rec.extend_from_slice(nal);
        }
        let mut n = Normalizer::new(Codec::Hevc);
        n.seed(&rec);
        let au = n.process(&annex_b(&[IDR_W_RADL, HFILLER], true), false);
        assert!(au.keyframe);
        assert_eq!(au.data, annex_b(&[VPS, HSPS, HPPS, IDR_W_RADL], true));
        let delta = n.process(&annex_b(&[TRAIL_R], false), false);
        assert!(!delta.keyframe);
        assert_eq!(delta.data, annex_b(&[TRAIL_R], true));
    }

    fn obu(ty: u8, payload: &[u8], sized: bool) -> Vec<u8> {
        let mut out = vec![(ty << 3) | if sized { 0x02 } else { 0 }];
        if sized {
            write_leb128(&mut out, payload.len() as u64);
        }
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn leb128_round_trips() {
        for v in [0u64, 1, 127, 128, 300, 16_383, 16_384, 1 << 40] {
            let mut buf = Vec::new();
            write_leb128(&mut buf, v);
            assert_eq!(read_leb128(&buf), Some((v, buf.len())));
        }
        assert_eq!(read_leb128(&[0x80, 0x80]), None);
    }

    #[test]
    fn av1_sequence_header_follows_the_temporal_delimiter_on_keyframes() {
        let seq = obu(OBU_SEQUENCE_HEADER, &[0x00, 0x00, 0x00, 0x0a], true);
        let td = obu(OBU_TEMPORAL_DELIMITER, &[], true);
        let key = obu(OBU_FRAME, &[0x10, 0x22, 0x33], true); // show_existing 0, frame_type 0
        let inter = obu(OBU_FRAME, &[0x30, 0x44], true); // frame_type 1

        let mut n = Normalizer::new(Codec::Av1);
        let first: Vec<u8> = [td.clone(), seq.clone(), key.clone()].concat();
        let au = n.process(&first, false);
        assert!(au.keyframe);
        assert_eq!(au.data, first);

        // Keyframe without the header: inserted after the TD; padding dropped.
        let bare: Vec<u8> = [td.clone(), key.clone(), obu(OBU_PADDING, &[0; 5], true)].concat();
        let au = n.process(&bare, true);
        assert_eq!(au.data, [td.clone(), seq.clone(), key.clone()].concat());

        // An inter frame is untouched.
        let au = n.process(&[td.clone(), inter.clone()].concat(), false);
        assert!(!au.keyframe);
        assert_eq!(au.data, [td, inter].concat());
    }

    #[test]
    fn av1_last_obu_without_size_field_gets_one_and_av1c_seeds() {
        let seq_payload = [0x00, 0x00, 0x00, 0x0a];
        let mut av1c = vec![0x81, 0x00, 0x0c, 0x00];
        av1c.extend_from_slice(&obu(OBU_SEQUENCE_HEADER, &seq_payload, true));
        let mut n = Normalizer::new(Codec::Av1);
        n.seed(&av1c);
        assert!(n.has_params());

        let unsized_key = obu(OBU_FRAME, &[0x10, 0x01, 0x02], false);
        let au = n.process(&unsized_key, true);
        let expected = [
            obu(OBU_SEQUENCE_HEADER, &seq_payload, true),
            obu(OBU_FRAME, &[0x10, 0x01, 0x02], true),
        ]
        .concat();
        assert_eq!(au.data, expected);
    }

    #[test]
    fn malformed_input_passes_through() {
        let mut n = Normalizer::new(Codec::Av1);
        let bad = [0x80, 0x01, 0x02];
        assert_eq!(n.process(&bad, true).data, bad.to_vec());
        let mut h = Normalizer::new(Codec::H264);
        let raw = [0x12, 0x34];
        assert_eq!(h.process(&raw, false).data, raw.to_vec());
    }
}
