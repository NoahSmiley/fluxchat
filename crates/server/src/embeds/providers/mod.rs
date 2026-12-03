//! Sites whose pages don't describe themselves well enough, or that have a
//! player: each is recognised from the link and read from a better source.

pub mod github;
pub mod players;
pub mod reddit;
pub mod twitter;
pub mod youtube;

/// The services providers call. Tests point these at a local server.
#[derive(Clone, Debug)]
pub struct Endpoints {
    pub youtube_oembed: String,
    pub youtube_thumbnails: String,
    pub vimeo_oembed: String,
    pub soundcloud_oembed: String,
    pub fxtwitter: String,
    pub github_api: String,
    pub vxreddit: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            youtube_oembed: "https://www.youtube.com/oembed".into(),
            youtube_thumbnails: "https://i.ytimg.com/vi".into(),
            vimeo_oembed: "https://vimeo.com/api/oembed.json".into(),
            soundcloud_oembed: "https://soundcloud.com/oembed".into(),
            fxtwitter: "https://api.fxtwitter.com".into(),
            github_api: "https://api.github.com".into(),
            vxreddit: "https://vxreddit.com".into(),
        }
    }
}

/// `1234` as "1,234", `12345` as "12.3K", `154361` as "154K", `1220841` as "1.2M".
pub fn compact_number(n: u64) -> String {
    fn scaled(n: u64, unit: u64, suffix: &str) -> String {
        let tenths = (n * 10 + unit / 2) / unit;
        if tenths.is_multiple_of(10) || tenths >= 1000 {
            format!("{}{suffix}", tenths / 10)
        } else {
            format!("{}.{}{suffix}", tenths / 10, tenths % 10)
        }
    }
    match n {
        0..10_000 => {
            let digits = n.to_string();
            let mut out = String::new();
            for (i, c) in digits.chars().enumerate() {
                if i > 0 && (digits.len() - i).is_multiple_of(3) {
                    out.push(',');
                }
                out.push(c);
            }
            out
        }
        10_000..999_950 => scaled(n, 1_000, "K"),
        _ => scaled(n, 1_000_000, "M"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_counts_compactly() {
        assert_eq!(compact_number(0), "0");
        assert_eq!(compact_number(999), "999");
        assert_eq!(compact_number(1234), "1,234");
        assert_eq!(compact_number(10_000), "10K");
        assert_eq!(compact_number(12_345), "12.3K");
        assert_eq!(compact_number(154_361), "154K");
        assert_eq!(compact_number(999_949), "999K");
        assert_eq!(compact_number(999_950), "1M");
        assert_eq!(compact_number(1_220_841), "1.2M");
        assert_eq!(compact_number(239_280_938), "239M");
    }
}
