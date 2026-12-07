//! Whether two descriptions are the same song: a library track and a YouTube video, or a search
//! and a track. Both sides are normalized the same way (accents and case folded, "&" read as
//! "and", punctuation and articles dropped), titles lose what catalogs and uploaders bolt on
//! ("(Remastered 2011)", "(feat. X)", "(Official Video)"), and a match needs the same title, an
//! artist in common and lengths within [`LENGTH_TOLERANCE_MS`].

/// Two takes of one song this far apart in length are still the same recording (a YouTube upload
/// a second or two longer than the album track); further apart they are different cuts: a live
/// take, an extended mix, a video with a skit.
pub const LENGTH_TOLERANCE_MS: u64 = 3_000;

/// Words a bracketed or dashed tail can hold that say how the song was released or uploaded,
/// never which song it is.
const NOISE: &[&str] = &[
    "official",
    "video",
    "audio",
    "lyric",
    "lyrics",
    "visualizer",
    "visualiser",
    "hd",
    "hq",
    "4k",
    "mv",
    "remaster",
    "remastered",
    "deluxe",
    "edition",
    "expanded",
    "anniversary",
    "bonus",
    "explicit",
    "clean",
    "version",
    "mono",
    "stereo",
    "single",
    "edit",
    "feat",
    "ft",
    "featuring",
    "with",
    "prod",
    "original",
    "mix",
];

/// Lowercase letters and digits in words: accents folded, "&" read as "and", everything else a
/// space, and the articles "the", "a" and "an" dropped. Scripts other than Latin are kept.
pub fn normalize(text: &str) -> String {
    let mut folded = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' | '+' => folded.push_str(" and "),
            _ => {
                for lower in c.to_lowercase() {
                    match fold(lower) {
                        Some(plain) => folded.push_str(plain),
                        None if lower.is_alphanumeric() => folded.push(lower),
                        // Apostrophes join a word ("don't"), anything else splits it.
                        None if matches!(lower, '\'' | '\u{2019}') => {}
                        None => folded.push(' '),
                    }
                }
            }
        }
    }
    folded
        .split_whitespace()
        .filter(|word| !matches!(*word, "the" | "a" | "an"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// The plain Latin letters for an accented one.
fn fold(c: char) -> Option<&'static str> {
    Some(match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' => "a",
        'æ' => "ae",
        'ç' | 'ć' | 'č' => "c",
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' => "e",
        'ì' | 'í' | 'î' | 'ï' | 'ī' => "i",
        'ñ' | 'ń' => "n",
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' => "o",
        'œ' => "oe",
        'ß' => "ss",
        'ś' | 'š' => "s",
        'ù' | 'ú' | 'û' | 'ü' | 'ū' => "u",
        'ý' | 'ÿ' => "y",
        'ž' | 'ź' | 'ż' => "z",
        'ł' => "l",
        _ => return None,
    })
}

/// Whether a bracketed or dashed tail is only release or upload noise.
fn is_noise(tail: &str) -> bool {
    let words: Vec<String> = normalize(tail)
        .split(' ')
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect();
    let Some(first) = words.first() else {
        return true;
    };
    // "(feat. X)", "(with X)", "(prod. X)": whatever follows is a credit.
    if matches!(first.as_str(), "feat" | "ft" | "featuring" | "with" | "prod") {
        return true;
    }
    // "(Remastered 2011)", "(Official Music Video)", "[HD]": noise words and years only.
    words.iter().all(|w| {
        NOISE.contains(&w.as_str())
            || w.chars().all(|c| c.is_ascii_digit())
            || matches!(w.as_str(), "music" | "and" | "of" | "from" | "radio" | "album")
    })
}

/// A title without the tails that don't name the song: bracketed groups of noise anywhere, and a
/// final " - Remastered 2011" style part. "Kid A - Remastered" is Kid A; "Song (Live)" keeps its
/// "(Live)", because a live take is another recording (its length decides).
pub fn clean_title(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    let mut rest = title;
    while let Some(open) = rest.find(['(', '[']) {
        let close_char = if rest[open..].starts_with('(') { ')' } else { ']' };
        let Some(close) = rest[open + 1..].find(close_char).map(|i| open + 1 + i) else {
            break;
        };
        out.push_str(&rest[..open]);
        let inner = &rest[open + 1..close];
        if !is_noise(inner) {
            out.push_str(&rest[open..=close]);
        }
        rest = &rest[close + 1..];
    }
    out.push_str(rest);
    // A dashed tail, as streaming catalogs write "Title - Remastered 2011".
    for dash in [" - ", " – ", " — "] {
        if let Some(at) = out.rfind(dash) {
            if is_noise(&out[at + dash.len()..]) {
                out.truncate(at);
            }
        }
    }
    let cleaned = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() {
        title.trim().to_string()
    } else {
        cleaned
    }
}

/// The title key two descriptions of one song share.
pub fn title_key(title: &str) -> String {
    normalize(&clean_title(title))
}

/// What a YouTube video says about the song in it: YouTube Music's own artist and track when the
/// result has them, else "Artist - Title" from the video's title, else the channel (without
/// " - Topic" or "VEVO") and the whole title.
pub fn youtube_song(
    title: &str,
    channel: &str,
    music_artist: Option<&str>,
    music_track: Option<&str>,
) -> (String, String) {
    if let (Some(artist), Some(track)) = (music_artist, music_track) {
        if !artist.trim().is_empty() && !track.trim().is_empty() {
            return (artist.trim().to_string(), track.trim().to_string());
        }
    }
    for dash in [" - ", " – ", " — "] {
        if let Some((artist, song)) = title.split_once(dash) {
            if !artist.trim().is_empty() && !song.trim().is_empty() {
                return (artist.trim().to_string(), song.trim().to_string());
            }
        }
    }
    (clean_channel(channel), title.trim().to_string())
}

/// A channel name as an artist: "Daft Punk - Topic" and "DaftPunkVEVO" are Daft Punk's.
pub fn clean_channel(channel: &str) -> String {
    let mut name = channel.trim();
    for suffix in [" - Topic", "VEVO", "Vevo", " Official", "Official"] {
        if let Some(stripped) = name.strip_suffix(suffix) {
            name = stripped.trim();
        }
    }
    name.to_string()
}

/// Whether two artist credits name someone in common: equal once normalized, or one inside the
/// other when the shorter has at least four characters ("Jay-Z" in "JAY-Z & Kanye West"; "Ye"
/// is too short to count inside "Yeah Yeah Yeahs"). Credits split at "&", "," and "/", and
/// "feat." parts count too.
pub fn artists_match(a: &str, b: &str) -> bool {
    let parts = |credit: &str| -> Vec<String> {
        let mut names = vec![normalize(credit)];
        for piece in credit.to_lowercase().split(['&', ',', '/', ';']) {
            for name in piece.split(" feat. ").chain(piece.split(" ft. ")) {
                let name = normalize(name);
                if !name.is_empty() {
                    names.push(name);
                }
            }
        }
        names.retain(|n| !n.is_empty());
        names
    };
    let (ours, theirs) = (parts(a), parts(b));
    let compact = |s: &str| s.replace(' ', "");
    ours.iter().any(|x| {
        theirs.iter().any(|y| {
            compact(x) == compact(y) || {
                // A whole name inside a longer credit ("weeknd" in "weeknd x daft punk").
                let (short, long) = if x.len() <= y.len() { (&x, &y) } else { (&y, &x) };
                short.chars().count() >= 4 && format!(" {long} ").contains(&format!(" {short} "))
            }
        })
    })
}

/// Whether two lengths can be the same recording. An unknown length (a track Jellyfin has not
/// finished scanning) leaves the decision to the title and artist.
pub fn lengths_match(a_ms: Option<u64>, b_ms: Option<u64>) -> bool {
    match (a_ms, b_ms) {
        (Some(a), Some(b)) => a.abs_diff(b) <= LENGTH_TOLERANCE_MS,
        _ => true,
    }
}

/// How well a library track answers a free-text search, or None when it doesn't: every word of
/// the query must start a word of the title, an artist or the album ("daft punk harder better"
/// finds Harder, Better, Faster, Stronger). Title words weigh most, a whole-title hit more.
pub fn search_score(
    query_words: &[&str],
    query_key: &str,
    title: &str,
    artists: &str,
    album: &str,
) -> Option<u32> {
    if query_words.is_empty() {
        return None;
    }
    let title_words: Vec<&str> = title.split(' ').collect();
    let artist_words: Vec<&str> = artists.split(' ').collect();
    let album_words: Vec<&str> = album.split(' ').collect();
    let starts = |words: &[&str], q: &str| words.iter().any(|w| w.starts_with(q));
    let mut score = 0;
    for q in query_words {
        if starts(&title_words, q) {
            score += 30;
        } else if starts(&artist_words, q) {
            score += 20;
        } else if starts(&album_words, q) {
            score += 10;
        } else {
            return None;
        }
    }
    if title == query_key {
        score += 100;
    } else if title.starts_with(query_key) {
        score += 40;
    }
    // Of two equal hits, the shorter title is the closer one.
    Some(score * 10 + 9u32.saturating_sub((title.len() / 8) as u32))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizing_folds_case_accents_ampersands_and_articles() {
        assert_eq!(normalize("Björk"), "bjork");
        assert_eq!(normalize("The Beatles"), "beatles");
        assert_eq!(normalize("Simon & Garfunkel"), "simon and garfunkel");
        assert_eq!(normalize("Don't Stop Me Now!"), "dont stop me now");
        assert_eq!(normalize("Harder, Better, Faster, Stronger"), "harder better faster stronger");
        assert_eq!(normalize("Sigur Rós – Hoppípolla"), "sigur ros hoppipolla");
        assert_eq!(normalize("坂本龍一"), "坂本龍一");
    }

    #[test]
    fn cleaning_drops_release_and_upload_noise_but_keeps_what_names_a_recording() {
        assert_eq!(clean_title("Kid A - Remastered 2011"), "Kid A");
        assert_eq!(clean_title("Song (feat. Someone)"), "Song");
        assert_eq!(clean_title("Song [feat. Someone]"), "Song");
        assert_eq!(clean_title("Discovery (Deluxe Edition)"), "Discovery");
        assert_eq!(
            clean_title("Harder, Better, Faster, Stronger (Official Video)"),
            "Harder, Better, Faster, Stronger"
        );
        assert_eq!(clean_title("Midnight City (Official Music Video) [HD]"), "Midnight City");
        assert_eq!(clean_title("Blinding Lights (Lyrics)"), "Blinding Lights");
        assert_eq!(clean_title("Hurt (Radio Edit)"), "Hurt");
        // These name another recording, so they stay and the length decides.
        assert_eq!(clean_title("Everlong (Live)"), "Everlong (Live)");
        assert_eq!(clean_title("One More Time (Remix)"), "One More Time (Remix)");
        // A title that is only a bracket keeps itself.
        assert_eq!(clean_title("(Official Video)"), "(Official Video)");
        assert_eq!(clean_title("Plain"), "Plain");
    }

    #[test]
    fn youtube_videos_name_their_song_by_music_fields_then_title_then_channel() {
        assert_eq!(
            youtube_song("whatever", "x", Some("Daft Punk"), Some("One More Time")),
            ("Daft Punk".into(), "One More Time".into())
        );
        assert_eq!(
            youtube_song("Daft Punk - Harder, Better, Faster, Stronger (Official Video)", "Daft Punk", None, None),
            ("Daft Punk".into(), "Harder, Better, Faster, Stronger (Official Video)".into())
        );
        assert_eq!(
            youtube_song("Around the World", "Daft Punk - Topic", None, None),
            ("Daft Punk".into(), "Around the World".into())
        );
        assert_eq!(clean_channel("DaftPunkVEVO"), "DaftPunk");
    }

    #[test]
    fn artists_match_on_equal_or_contained_credits_of_four_letters_or_more() {
        assert!(artists_match("Daft Punk", "daft punk"));
        assert!(artists_match("JAY-Z & Kanye West", "Jay-Z"));
        assert!(artists_match("Kanye West", "JAY-Z, Kanye West"));
        assert!(artists_match("Daft Punk feat. Pharrell Williams", "Pharrell Williams"));
        assert!(artists_match("DaftPunk", "Daft Punk"), "a channel's run-together name");
        assert!(!artists_match("Ye", "Yeah Yeah Yeahs"), "too short to count inside a name");
        assert!(!artists_match("Muse", "Radiohead"));
    }

    #[test]
    fn lengths_match_within_three_seconds_or_when_one_is_unknown() {
        assert!(lengths_match(Some(224_000), Some(226_900)));
        assert!(!lengths_match(Some(224_000), Some(227_100)));
        assert!(!lengths_match(Some(224_000), Some(324_000)), "a live take");
        assert!(lengths_match(None, Some(1)));
    }

    #[test]
    fn search_needs_every_word_and_ranks_title_hits_first() {
        let q = normalize("daft punk harder better");
        let words: Vec<&str> = q.split(' ').collect();
        let hit = search_score(&words, &q, "harder better faster stronger", "daft punk", "discovery");
        assert!(hit.is_some());
        assert!(search_score(&words, &q, "one more time", "daft punk", "discovery").is_none());

        let q = normalize("discovery");
        let words: Vec<&str> = q.split(' ').collect();
        let title_hit = search_score(&words, &q, "discovery", "someone", "other").unwrap();
        let album_hit = search_score(&words, &q, "one more time", "daft punk", "discovery").unwrap();
        assert!(title_hit > album_hit);

        let q = normalize("one more");
        let words: Vec<&str> = q.split(' ').collect();
        let exact = search_score(&words, &q, "one more", "x", "y").unwrap();
        let longer = search_score(&words, &q, "one more time", "x", "y").unwrap();
        assert!(exact > longer);
    }
}
