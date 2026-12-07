//! The fake GIF provider, for tests and the dev stack (`GIF_PROVIDER=fake`): the same answers for
//! the same questions, with no network. Its GIFs are a fixed catalog over eight short loops built
//! into the server, plainly synthetic (a light square moving on a muted ground, made with ffmpeg):
//! an animated WebP for the picker and an MP4 for messages, served through the same media path as
//! KLIPY's. Search matches titles and tags; anything else finds nothing.

use super::{Item, Medium, Page};

/// What the picker calls it ("Search Test GIFs").
pub const NAME: &str = "Test GIFs";
/// Its "site" and share links: a name that never resolves (RFC 2606), so nothing is fetched.
pub const SITE: &str = "gifs.invalid";
pub const SHARE_PREFIX: &str = "https://gifs.invalid/gifs/";
pub const HOME: &str = "https://gifs.invalid";
/// Where its media "live": only ever served from the bytes below.
const MEDIA_ORIGIN: &str = "https://media.gifs.invalid";
const PER_PAGE: usize = 12;

/// Each loop's picker WebP and message MP4, with their sizes.
struct Clip {
    webp: &'static [u8],
    mp4: &'static [u8],
    preview: (u32, u32),
    full: (u32, u32),
}

const CLIPS: [Clip; 8] = [
    Clip {
        webp: include_bytes!("fake/clip0.webp"),
        mp4: include_bytes!("fake/clip0.mp4"),
        preview: (312, 176),
        full: (480, 272),
    },
    Clip {
        webp: include_bytes!("fake/clip1.webp"),
        mp4: include_bytes!("fake/clip1.mp4"),
        preview: (312, 312),
        full: (400, 400),
    },
    Clip {
        webp: include_bytes!("fake/clip2.webp"),
        mp4: include_bytes!("fake/clip2.mp4"),
        preview: (312, 390),
        full: (384, 480),
    },
    Clip {
        webp: include_bytes!("fake/clip3.webp"),
        mp4: include_bytes!("fake/clip3.mp4"),
        preview: (312, 208),
        full: (480, 320),
    },
    Clip {
        webp: include_bytes!("fake/clip4.webp"),
        mp4: include_bytes!("fake/clip4.mp4"),
        preview: (312, 156),
        full: (480, 240),
    },
    Clip {
        webp: include_bytes!("fake/clip5.webp"),
        mp4: include_bytes!("fake/clip5.mp4"),
        preview: (312, 550),
        full: (272, 480),
    },
    Clip {
        webp: include_bytes!("fake/clip6.webp"),
        mp4: include_bytes!("fake/clip6.mp4"),
        preview: (312, 312),
        full: (360, 360),
    },
    Clip {
        webp: include_bytes!("fake/clip7.webp"),
        mp4: include_bytes!("fake/clip7.mp4"),
        preview: (312, 224),
        full: (400, 288),
    },
];

/// The catalog, in trending order: a title and what a search may also find it by.
const CATALOG: [(&str, &str); 36] = [
    ("Wave", "hello hi bye"),
    ("High five", "yes win team"),
    ("Thumbs up", "ok yes good"),
    ("Slow clap", "applause well done"),
    ("Shrug", "dunno whatever"),
    ("Facepalm", "ugh no"),
    ("Dance", "party happy"),
    ("Party", "celebrate dance"),
    ("Mind blown", "wow amazing"),
    ("Nope", "no never"),
    ("Yes", "ok agree"),
    ("Laughing", "lol funny"),
    ("Sleepy", "tired night"),
    ("Coffee", "morning tired"),
    ("Cheers", "drink celebrate"),
    ("Good morning", "hello morning"),
    ("Good night", "sleep bye"),
    ("Thank you", "thanks grateful"),
    ("Hello there", "hi hello"),
    ("Bye", "goodbye wave"),
    ("Excited", "happy yay"),
    ("Waiting", "bored clock"),
    ("Typing", "busy work"),
    ("Popcorn", "drama watching"),
    ("Applause", "clap bravo"),
    ("Celebrate", "party win"),
    ("Confused", "what huh"),
    ("Eye roll", "whatever sure"),
    ("Hug", "love friends"),
    ("Love", "heart hug"),
    ("Sad", "cry down"),
    ("Angry", "mad rage"),
    ("Surprised", "wow omg"),
    ("Cool", "nice sunglasses"),
    ("Ok", "fine sure"),
    ("Win", "victory yes"),
];

pub struct Fake;

fn slug(index: usize) -> String {
    let words: Vec<String> = CATALOG[index].0.split(' ').map(str::to_lowercase).collect();
    format!("{}-{}", words.join("-"), index + 1)
}

fn item(index: usize) -> Item {
    let clip_no = index % CLIPS.len();
    let clip = &CLIPS[clip_no];
    Item {
        id: slug(index),
        title: CATALOG[index].0.to_string(),
        preview: Medium {
            url: format!("{MEDIA_ORIGIN}/clip{clip_no}.webp"),
            width: clip.preview.0,
            height: clip.preview.1,
            content_type: "image/webp",
        },
        full: Medium {
            url: format!("{MEDIA_ORIGIN}/clip{clip_no}.mp4"),
            width: clip.full.0,
            height: clip.full.1,
            content_type: "video/mp4",
        },
    }
}

fn page_of(indexes: Vec<usize>, page: u32) -> Page {
    let start = (page.max(1) as usize - 1) * PER_PAGE;
    Page {
        items: indexes
            .iter()
            .skip(start)
            .take(PER_PAGE)
            .map(|&i| item(i))
            .collect(),
        has_next: indexes.len() > start + PER_PAGE,
    }
}

impl Fake {
    pub fn trending(&self, page: u32) -> Page {
        page_of((0..CATALOG.len()).collect(), page)
    }

    pub fn search(&self, query: &str, page: u32) -> Page {
        let query = query.trim().to_lowercase();
        let found = (0..CATALOG.len())
            .filter(|&i| {
                let (title, tags) = CATALOG[i];
                title.to_lowercase().contains(&query)
                    || tags.split(' ').any(|tag| tag.starts_with(&query))
            })
            .collect();
        page_of(found, page)
    }

    pub fn items(&self, ids: &[String]) -> Vec<Item> {
        ids.iter()
            .filter_map(|id| (0..CATALOG.len()).find(|&i| slug(i) == *id))
            .map(item)
            .collect()
    }
}

/// The GIF a share link (`https://gifs.invalid/gifs/{slug}`) names.
pub fn id_in(url: &url::Url) -> Option<String> {
    if url.host_str()? != SITE {
        return None;
    }
    let slug = url.path().strip_prefix("/gifs/")?.trim_end_matches('/');
    super::klipy::is_slug(slug).then(|| slug.to_string())
}

/// A medium's bytes, for an address this provider gave.
pub fn bytes(url: &str) -> Option<&'static [u8]> {
    let name = url.strip_prefix(MEDIA_ORIGIN)?.strip_prefix("/clip")?;
    let (number, ext) = name.split_once('.')?;
    let clip = CLIPS.get(number.parse::<usize>().ok()?)?;
    match ext {
        "webp" => Some(clip.webp),
        "mp4" => Some(clip.mp4),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_the_same_every_time() {
        let fake = Fake;
        let first = fake.trending(1);
        assert_eq!(first.items.len(), PER_PAGE);
        assert!(first.has_next);
        assert_eq!(first.items[0].id, "wave-1");
        assert_eq!(fake.trending(1).items[3].id, first.items[3].id);
        assert!(!fake.trending(3).has_next);
        assert!(fake.trending(4).items.is_empty());

        let hello: Vec<String> = fake
            .search("Hello", 1)
            .items
            .into_iter()
            .map(|i| i.title)
            .collect();
        assert_eq!(hello, ["Wave", "Good morning", "Hello there"]);
        assert!(fake.search("zzz", 1).items.is_empty());
        assert_eq!(
            fake.items(&["party-8".into(), "nope".into()])[0].title,
            "Party"
        );
    }

    #[test]
    fn serves_only_its_own_media() {
        let item = item(9);
        assert_eq!(
            bytes(&item.preview.url).map(|b| &b[8..12]),
            Some(&b"WEBP"[..])
        );
        assert_eq!(bytes(&item.full.url).map(|b| &b[4..8]), Some(&b"ftyp"[..]));
        assert_eq!(bytes("https://media.gifs.invalid/clip9.mp4"), None);
        assert_eq!(bytes("https://static.klipy.com/clip1.mp4"), None);
        assert_eq!(
            id_in(&url::Url::parse("https://gifs.invalid/gifs/wave-1").unwrap()).as_deref(),
            Some("wave-1")
        );
    }

    #[test]
    fn the_built_in_sizes_are_the_files_sizes() {
        for clip in &CLIPS {
            assert_eq!(crate::embeds::media::mp4_size(clip.mp4), Some(clip.full));
            let size = imagesize::blob_size(clip.webp).unwrap();
            assert_eq!((size.width as u32, size.height as u32), clip.preview);
        }
    }
}
