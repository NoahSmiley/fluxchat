//! Scaling proxied images to the size they are shown. Each image is served at a
//! few fixed widths, made on first request: decoded within limits, turned
//! upright, scaled down (never up) and re-encoded as JPEG, or as PNG when it has
//! transparency or is a flat-colour graphic. An image already no wider than
//! asked for is never made lossier: a PNG may only be recompressed. Animated
//! images and formats this can't decode go out as they came, and so does
//! anything re-encoding wouldn't make smaller.

use fast_image_resize as fr;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageReader, Limits};
use std::collections::HashSet;
use std::io::Cursor;

use super::media::sniff_image;

/// The widths served, in device pixels; a request is rounded up to the next.
/// The client asks for its display size times the device pixel ratio: 64 for
/// icons, 160 for card thumbnails, 480 or 840 for images in chat (420 px at 1x
/// or 2x), up to 2560 for the image viewer.
pub const WIDTHS: [u32; 9] = [64, 160, 320, 480, 640, 840, 1280, 1920, 2560];
/// For requests without a width (clients from before widths): the largest image
/// in chat on a 2x display.
pub const DEFAULT_WIDTH: u32 = 840;

/// Larger images are served as they are, never decoded: about a 48 MP photo.
const MAX_PIXELS: u64 = 50_000_000;
/// The most a decode may allocate (50 MP at four bytes a pixel, and some).
const MAX_DECODE_BYTES: u64 = 256 * 1024 * 1024;
const JPEG_QUALITY: u8 = 80;
/// Lossless sources with at most this many colours (logos, diagrams, anything
/// from a GIF) stay PNG.
const FLAT_COLOURS: usize = 256;
const FLAT_GREYS: usize = 16;

/// The served width for a requested one.
pub fn served_width(requested: Option<u32>) -> u32 {
    match requested {
        None | Some(0) => DEFAULT_WIDTH,
        Some(w) => WIDTHS
            .iter()
            .copied()
            .find(|&served| served >= w)
            .unwrap_or(WIDTHS[WIDTHS.len() - 1]),
    }
}

#[derive(Debug, PartialEq)]
pub enum Output {
    /// The image, scaled and re-encoded.
    Encoded(Vec<u8>),
    /// Serve the original bytes.
    Original,
}

/// The image in `original` at most `width` pixels wide.
pub fn render(original: &[u8], width: u32) -> Output {
    match rendered(original, width) {
        Some(bytes) if bytes.len() < original.len() => Output::Encoded(bytes),
        _ => Output::Original,
    }
}

fn rendered(original: &[u8], width: u32) -> Option<Vec<u8>> {
    let (mime, w, h) = sniff_image(original)?;
    let decodable = matches!(
        mime,
        "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/bmp" | "image/x-icon"
    );
    if !decodable || u64::from(w) * u64::from(h) > MAX_PIXELS || is_animated(mime, original) {
        return None;
    }
    let (image, icc) = decode(original)?;
    let shrink = image.width() > width;
    // At its own size an image never gets lossier: a lossy one would only lose
    // quality by re-encoding, a lossless one may only be recompressed.
    let lossy_source = matches!(mime, "image/jpeg" | "image/webp");
    if !shrink && lossy_source {
        return None;
    }
    let (image, lossless) = match Pixels::of(image, !lossy_source) {
        Pixels::Opaque(image) => (image.into(), !shrink),
        Pixels::Lossless(image) => (image, true),
    };
    let image = if shrink { scale(image, width)? } else { image };
    if lossless {
        encode_png(&image, icc.as_deref())
    } else {
        encode_jpeg(&image, icc.as_deref())
    }
}

/// The pixel size an image is shown at: its own, turned by its EXIF orientation.
pub fn upright_size(bytes: &[u8], width: u32, height: u32) -> (u32, u32) {
    let turned = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()
        .and_then(|reader| reader.into_decoder().ok())
        .and_then(|mut decoder| decoder.orientation().ok())
        .is_some_and(|o| {
            matches!(
                o,
                Orientation::Rotate90
                    | Orientation::Rotate270
                    | Orientation::Rotate90FlipH
                    | Orientation::Rotate270FlipH
            )
        });
    if turned {
        (height, width)
    } else {
        (width, height)
    }
}

/// The image upright, and its colour profile unless it's plain sRGB (which an
/// untagged image is taken to be anyway).
fn decode(bytes: &[u8]) -> Option<(DynamicImage, Option<Vec<u8>>)> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let icc = decoder
        .icc_profile()
        .ok()
        .flatten()
        .filter(|icc| !is_srgb(icc));
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    Some((image, icc))
}

enum Pixels {
    /// No transparency and many colours: a photo, for JPEG.
    Opaque(Opaque),
    /// Transparency, or a flat-colour graphic: for PNG.
    Lossless(DynamicImage),
}

enum Opaque {
    Gray(image::GrayImage),
    Rgb(image::RgbImage),
}

impl From<Opaque> for DynamicImage {
    fn from(image: Opaque) -> Self {
        match image {
            Opaque::Gray(gray) => DynamicImage::ImageLuma8(gray),
            Opaque::Rgb(rgb) => DynamicImage::ImageRgb8(rgb),
        }
    }
}

impl Pixels {
    /// Eight bits a channel, alpha kept only when something is see-through.
    /// Converts in place where it can: a decoded photo is the largest thing in
    /// memory here.
    fn of(image: DynamicImage, lossless_source: bool) -> Self {
        let gray = !image.color().has_color();
        if image.color().has_alpha() {
            let see_through = match &image {
                DynamicImage::ImageLumaA8(la) => la.pixels().any(|p| p[1] < 255),
                DynamicImage::ImageRgba8(rgba) => rgba.pixels().any(|p| p[3] < 255),
                deep => deep.to_rgba8().pixels().any(|p| p[3] < 255),
            };
            if see_through {
                return Self::Lossless(if gray {
                    DynamicImage::ImageLumaA8(image.into_luma_alpha8())
                } else {
                    DynamicImage::ImageRgba8(image.into_rgba8())
                });
            }
        }
        let opaque = if gray {
            Opaque::Gray(image.into_luma8())
        } else {
            Opaque::Rgb(image.into_rgb8())
        };
        if lossless_source && is_flat(&opaque) {
            return Self::Lossless(opaque.into());
        }
        Self::Opaque(opaque)
    }
}

/// At most `FLAT_COLOURS` distinct colours, or `FLAT_GREYS` levels of grey
/// (every 8-bit grey image has at most 256; line art has a handful). Runs of
/// one colour cost a compare.
fn is_flat(image: &Opaque) -> bool {
    fn at_most(limit: usize, colours: impl Iterator<Item = u32>) -> bool {
        let mut seen = HashSet::new();
        let mut last = None;
        for colour in colours {
            if last != Some(colour) {
                last = Some(colour);
                seen.insert(colour);
                if seen.len() > limit {
                    return false;
                }
            }
        }
        true
    }
    match image {
        Opaque::Gray(gray) => at_most(FLAT_GREYS, gray.as_raw().iter().map(|&v| u32::from(v))),
        Opaque::Rgb(rgb) => at_most(
            FLAT_COLOURS,
            rgb.pixels()
                .map(|p| u32::from_le_bytes([p[0], p[1], p[2], 0])),
        ),
    }
}

/// `image` scaled to `width` wide, keeping its shape: Lanczos3, with alpha
/// premultiplied so see-through edges don't darken. The premultiplying is done
/// in place; the resizer would otherwise copy the whole source to do it.
fn scale(mut image: DynamicImage, width: u32) -> Option<DynamicImage> {
    let height = (u64::from(image.height()) * u64::from(width) + u64::from(image.width()) / 2)
        / u64::from(image.width());
    let height = u32::try_from(height).ok()?.max(1);
    let mut scaled = DynamicImage::new(width, height, image.color());
    let alpha = image.color().has_alpha();
    let mul_div = fr::MulDiv::default();
    if alpha {
        mul_div.multiply_alpha_inplace(&mut image).ok()?;
    }
    let options = fr::ResizeOptions::new()
        .resize_alg(fr::ResizeAlg::Convolution(fr::FilterType::Lanczos3))
        .use_alpha(false);
    fr::Resizer::new()
        .resize(&image, &mut scaled, &options)
        .map_err(|e| tracing::warn!("Scaling an embed image: {e}"))
        .ok()?;
    if alpha {
        mul_div.divide_alpha_inplace(&mut scaled).ok()?;
    }
    Some(scaled)
}

/// Baseline JPEG with 4:2:0 chroma (averaged, as libjpeg does) and optimised
/// Huffman tables.
fn encode_jpeg(image: &DynamicImage, icc: Option<&[u8]>) -> Option<Vec<u8>> {
    let (bytes, colour) = match image {
        DynamicImage::ImageLuma8(gray) => (gray.as_raw(), jpeg_encoder::ColorType::Luma),
        DynamicImage::ImageRgb8(rgb) => (rgb.as_raw(), jpeg_encoder::ColorType::Rgb),
        _ => return None,
    };
    let mut out = Vec::new();
    let mut encoder = jpeg_encoder::Encoder::new(&mut out, JPEG_QUALITY);
    encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_2_2);
    encoder.set_chroma_subsampling_method(jpeg_encoder::ChromaSubsamplingMethod::Average);
    encoder.set_optimized_huffman_tables(true);
    if let Some(icc) = icc {
        encoder.add_icc_profile(icc).ok()?;
    }
    let width = u16::try_from(image.width()).ok()?;
    let height = u16::try_from(image.height()).ok()?;
    encoder.encode(bytes, width, height, colour).ok()?;
    Some(out)
}

fn encode_png(image: &DynamicImage, icc: Option<&[u8]>) -> Option<Vec<u8>> {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    let mut out = Vec::new();
    let mut encoder =
        PngEncoder::new_with_quality(&mut out, CompressionType::Default, FilterType::Adaptive);
    if let Some(icc) = icc {
        encoder.set_icc_profile(icc.to_vec()).ok()?;
    }
    encoder
        .write_image(
            image.as_bytes(),
            image.width(),
            image.height(),
            image.color().into(),
        )
        .ok()?;
    Some(out)
}

fn is_animated(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        // Anything but a GIF read cleanly to its end with one frame counts as
        // animated, so a GIF never loses its motion.
        "image/gif" => gif_frames(bytes) != Some(1),
        "image/png" => is_apng(bytes),
        "image/webp" => is_animated_webp(bytes),
        _ => false,
    }
}

/// The number of frames in a GIF, `None` if it doesn't parse to its trailer.
fn gif_frames(gif: &[u8]) -> Option<usize> {
    fn table_size(flags: u8) -> usize {
        if flags & 0x80 == 0 {
            0
        } else {
            3 << ((flags & 7) + 1)
        }
    }
    fn skip_sub_blocks(gif: &[u8], mut at: usize) -> Option<usize> {
        loop {
            let len = usize::from(*gif.get(at)?);
            at += 1 + len;
            if len == 0 {
                return Some(at);
            }
        }
    }
    // Header (6 bytes), logical screen descriptor (7), global colour table.
    let mut at = 13 + table_size(*gif.get(10)?);
    let mut frames = 0;
    loop {
        match *gif.get(at)? {
            0x21 => at = skip_sub_blocks(gif, at + 2)?,
            0x2C => {
                frames += 1;
                // Descriptor (10 bytes), local colour table, LZW code size, data.
                at += 10 + table_size(*gif.get(at + 9)?) + 1;
                at = skip_sub_blocks(gif, at)?;
            }
            0x3B => return Some(frames),
            _ => return None,
        }
    }
}

/// An animated PNG has an `acTL` chunk before its first `IDAT`. A PNG that
/// can't be walked to its image data is treated as animated.
fn is_apng(png: &[u8]) -> bool {
    let mut at = 8;
    while let Some(header) = png.get(at..at + 8) {
        let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        match &header[4..8] {
            b"acTL" => return true,
            b"IDAT" => return false,
            _ => at = at.saturating_add(12).saturating_add(len),
        }
    }
    true
}

/// An extended WebP with the animation flag set.
fn is_animated_webp(webp: &[u8]) -> bool {
    webp.get(12..16) == Some(b"VP8X") && webp.get(20).is_some_and(|flags| flags & 0x02 != 0)
}

/// An sRGB profile, by its description (`desc`, as ASCII or UTF-16).
fn is_srgb(icc: &[u8]) -> bool {
    let read_u32 = |at: usize| -> Option<usize> {
        Some(u32::from_be_bytes(icc.get(at..at + 4)?.try_into().ok()?) as usize)
    };
    let description = || -> Option<&[u8]> {
        let count = read_u32(128)?;
        (0..count.min(100)).find_map(|i| {
            let entry = 132 + i * 12;
            if icc.get(entry..entry + 4)? != b"desc" {
                return None;
            }
            let offset = read_u32(entry + 4)?;
            let size = read_u32(entry + 8)?;
            icc.get(offset..offset.checked_add(size)?)
        })
    };
    description().is_some_and(|desc| {
        desc.windows(4).any(|w| w == b"sRGB") || desc.windows(8).any(|w| w == b"\0s\0R\0G\0B")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage, Rgba, RgbaImage};

    /// A photo-like image: smooth gradients and noise, thousands of colours.
    fn photo(width: u32, height: u32) -> RgbImage {
        RgbImage::from_fn(width, height, |x, y| {
            let noise = ((x * 7919 + y * 104_729) % 23) as u8;
            Rgb([
                (x * 255 / width) as u8 ^ noise,
                (y * 255 / height) as u8,
                ((x + y) % 256) as u8,
            ])
        })
    }

    fn png_of(image: &DynamicImage) -> Vec<u8> {
        let mut out = Vec::new();
        image
            .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    fn jpeg_of(image: &RgbImage, quality: u8) -> Vec<u8> {
        let mut out = Vec::new();
        jpeg_encoder::Encoder::new(&mut out, quality)
            .encode(
                image.as_raw(),
                image.width() as u16,
                image.height() as u16,
                jpeg_encoder::ColorType::Rgb,
            )
            .unwrap();
        out
    }

    fn decoded(output: Output) -> (image::ImageFormat, DynamicImage) {
        let Output::Encoded(bytes) = output else {
            panic!("expected a re-encoded image");
        };
        let format = image::guess_format(&bytes).unwrap();
        (format, image::load_from_memory(&bytes).unwrap())
    }

    #[test]
    fn widths_round_up_to_the_served_ones() {
        assert_eq!(served_width(None), 840);
        assert_eq!(served_width(Some(0)), 840);
        assert_eq!(served_width(Some(1)), 64);
        assert_eq!(served_width(Some(40)), 64);
        assert_eq!(served_width(Some(160)), 160);
        assert_eq!(served_width(Some(161)), 320);
        assert_eq!(served_width(Some(800)), 840);
        assert_eq!(served_width(Some(100_000)), 2560);
    }

    #[test]
    fn photos_shrink_to_jpeg() {
        let original = png_of(&DynamicImage::ImageRgb8(photo(1600, 1200)));
        let (format, image) = decoded(render(&original, 640));
        assert_eq!(format, image::ImageFormat::Jpeg);
        assert_eq!((image.width(), image.height()), (640, 480));

        // Grey stays grey (one channel), alpha that's all opaque goes.
        let rgba = DynamicImage::ImageRgb8(photo(1600, 1200)).to_rgba8();
        let grey = DynamicImage::ImageRgba8(rgba).grayscale();
        assert_eq!(grey.color(), image::ColorType::La8);
        let (format, image) = decoded(render(&png_of(&grey), 640));
        assert_eq!(format, image::ImageFormat::Jpeg);
        assert_eq!(image.color(), image::ColorType::L8);
    }

    #[test]
    fn transparency_stays_png() {
        let image = RgbaImage::from_fn(1000, 500, |x, y| {
            let alpha = if x < 500 { 0 } else { 255 };
            Rgba([
                (x % 256) as u8,
                (y % 256) as u8,
                ((x * y) % 256) as u8,
                alpha,
            ])
        });
        let original = png_of(&DynamicImage::ImageRgba8(image));
        let (format, image) = decoded(render(&original, 320));
        assert_eq!(format, image::ImageFormat::Png);
        assert_eq!((image.width(), image.height()), (320, 160));
        assert!(image.color().has_alpha());
        assert_eq!(image.to_rgba8().get_pixel(10, 80)[3], 0);
    }

    #[test]
    fn flat_graphics_stay_png_and_opaque_alpha_is_dropped() {
        let image = RgbaImage::from_fn(1200, 600, |x, _| {
            if (x / 100) % 2 == 0 {
                Rgba([200, 30, 30, 255])
            } else {
                Rgba([255, 255, 255, 255])
            }
        });
        let original = png_of(&DynamicImage::ImageRgba8(image));
        let (format, image) = decoded(render(&original, 480));
        assert_eq!(format, image::ImageFormat::Png);
        assert_eq!((image.width(), image.height()), (480, 240));
        assert!(!image.color().has_alpha());
    }

    #[test]
    fn small_enough_jpegs_are_left_alone() {
        let original = jpeg_of(&photo(600, 400), 90);
        assert_eq!(render(&original, 840), Output::Original);
        assert_eq!(render(&original, 2560), Output::Original);
        let (_, image) = decoded(render(&original, 320));
        assert_eq!((image.width(), image.height()), (320, 213));
    }

    #[test]
    fn small_enough_pngs_stay_lossless() {
        // A photo saved as PNG, with the fastest compression: a JPEG would be far
        // smaller, but at its own size it only gets recompressed.
        let mut original = Vec::new();
        image::codecs::png::PngEncoder::new_with_quality(
            &mut original,
            image::codecs::png::CompressionType::Fast,
            image::codecs::png::FilterType::NoFilter,
        )
        .write_image(
            photo(600, 400).as_raw(),
            600,
            400,
            image::ExtendedColorType::Rgb8,
        )
        .unwrap();
        let (format, image) = decoded(render(&original, 840));
        assert_eq!(format, image::ImageFormat::Png);
        assert_eq!((image.width(), image.height()), (600, 400));
        // Scaled down, it becomes a JPEG.
        let (format, _) = decoded(render(&original, 320));
        assert_eq!(format, image::ImageFormat::Jpeg);
    }

    #[test]
    fn nothing_grows() {
        // Squeezed hard already: at quality 80, even a smaller copy is bigger.
        let original = jpeg_of(&photo(600, 400), 15);
        assert_eq!(render(&original, 480), Output::Original);
    }

    #[test]
    fn exif_orientation_is_applied() {
        // A 400x200 JPEG whose EXIF says to turn it 90 degrees clockwise.
        let mut exif = b"Exif\0\0MM\0\x2a\0\0\0\x08\0\x01".to_vec();
        exif.extend_from_slice(&[0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0]);
        exif.extend_from_slice(&[0, 0, 0, 0]);
        let mut out = Vec::new();
        let mut encoder = jpeg_encoder::Encoder::new(&mut out, 90);
        encoder.add_app_segment(1, exif).unwrap();
        let source = photo(400, 200);
        encoder
            .encode(source.as_raw(), 400, 200, jpeg_encoder::ColorType::Rgb)
            .unwrap();
        assert_eq!(upright_size(&out, 400, 200), (200, 400));
        let (_, image) = decoded(render(&out, 160));
        assert_eq!((image.width(), image.height()), (160, 320));
    }

    #[test]
    fn animations_and_undecodable_images_pass_through() {
        // Two frames: header, screen (1x1, no table), two image blocks, trailer.
        let frame = [0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4C, 0x01, 0];
        let mut gif = b"GIF89a\x01\0\x01\0\0\0\0".to_vec();
        gif.extend_from_slice(&frame);
        let one_frame = [gif.clone(), vec![0x3B]].concat();
        assert_eq!(gif_frames(&one_frame), Some(1));
        assert!(!is_animated("image/gif", &one_frame));
        gif.extend_from_slice(&frame);
        gif.push(0x3B);
        assert_eq!(gif_frames(&gif), Some(2));
        assert!(is_animated("image/gif", &gif));
        assert_eq!(render(&gif, 64), Output::Original);
        // Cut short: can't prove it's one frame.
        assert_eq!(gif_frames(&gif[..20]), None);

        let mut apng = png_of(&DynamicImage::ImageRgb8(photo(900, 10)));
        assert!(!is_apng(&apng));
        let ihdr_end = 8 + 12 + 13;
        let actl = [
            &[0, 0, 0, 8][..],
            b"acTL",
            &[0, 0, 0, 2, 0, 0, 0, 0],
            &[0; 4],
        ]
        .concat();
        apng.splice(ihdr_end..ihdr_end, actl);
        assert!(is_apng(&apng));
        assert_eq!(render(&apng, 320), Output::Original);

        let mut webp = b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0".to_vec();
        webp.extend_from_slice(&[0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert!(is_animated_webp(&webp));
        webp[20] = 0x10;
        assert!(!is_animated_webp(&webp));

        // A PNG header with no pixels behind it.
        let mut fake = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];
        fake.extend_from_slice(b"IHDR\0\0\x04\0\0\0\x03\0\x08\x06\0\0\0\0\0\0\0");
        assert_eq!(render(&fake, 64), Output::Original);
    }

    #[test]
    fn decompression_bombs_are_not_decoded() {
        // 20000 x 20000 claimed in a few dozen bytes.
        let mut bomb = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];
        bomb.extend_from_slice(b"IHDR");
        bomb.extend_from_slice(&20_000u32.to_be_bytes());
        bomb.extend_from_slice(&20_000u32.to_be_bytes());
        bomb.extend_from_slice(&[8, 2, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(render(&bomb, 840), Output::Original);
    }

    #[test]
    fn srgb_profiles_are_recognised() {
        let profile = |desc: &[u8]| {
            let mut icc = vec![0u8; 128];
            icc.extend_from_slice(&1u32.to_be_bytes());
            icc.extend_from_slice(b"desc");
            icc.extend_from_slice(&144u32.to_be_bytes());
            icc.extend_from_slice(&(desc.len() as u32).to_be_bytes());
            icc.extend_from_slice(desc);
            icc
        };
        assert!(is_srgb(&profile(
            b"desc\0\0\0\0\0\0\0\x12sRGB IEC61966-2.1"
        )));
        assert!(is_srgb(&profile(b"mluc\0\0\0\0\0s\0R\0G\0B")));
        assert!(!is_srgb(&profile(b"desc\0\0\0\0\0\0\0\x0bDisplay P3")));
        assert!(!is_srgb(&[]));
    }
}
