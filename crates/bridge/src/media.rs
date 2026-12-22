//! Generated videos for the page's `<video>`: whole files and byte ranges.
//!
//! The desktop app answers its `prism-media:` scheme with this, the dev server
//! `/media/`. Only videos of the image library are given out; a player asks
//! for ranges, so a large file is never read whole.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// The scheme's name in the desktop app.
pub const SCHEME: &str = "prism-media";
/// The most one answer to a range carries; a player asks for the rest.
const PIECE: u64 = 4 * 1024 * 1024;

#[derive(Debug, Default)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

/// The library's video under this (percent-encoded) address path.
pub fn video(address: &str) -> Option<PathBuf> {
    let text = percent(address.trim_start_matches('/'))?;
    let p = PathBuf::from(text);
    is_library_video(&p).then_some(p)
}

pub fn is_library_video(p: &Path) -> bool {
    prism_engine::images::video::is_video(p) && prism_engine::images::in_library(p)
}

pub fn reply(address: &str, range: Option<&str>) -> Reply {
    let refuse = |status| Reply { status, ..Default::default() };
    let Some(path) = video(address) else { return refuse(404) };
    let Ok(mut f) = std::fs::File::open(&path) else { return refuse(404) };
    let Ok(len) = f.metadata().map(|m| m.len()) else { return refuse(404) };
    let span = match range.map(|r| parse(r, len)) {
        None => None,
        Some(Some(s)) => Some(s),
        Some(None) => return Reply { status: 416, headers: vec![("content-range", format!("bytes */{len}"))], body: vec![] },
    };
    let (from, to) = span.unwrap_or((0, len.saturating_sub(1)));
    let mut body = Vec::new();
    if f.seek(SeekFrom::Start(from)).is_err() || f.take((to + 1).saturating_sub(from).min(len)).read_to_end(&mut body).is_err() {
        return refuse(500);
    }
    let mut headers = vec![("content-type", "video/mp4".to_string()), ("accept-ranges", "bytes".into()), ("content-length", body.len().to_string())];
    if span.is_some() {
        headers.push(("content-range", format!("bytes {from}-{to}/{len}")));
    }
    Reply { status: if span.is_some() { 206 } else { 200 }, headers, body }
}

/// "bytes=a-b", "bytes=a-" or "bytes=-n" as first and last byte, a piece at most.
fn parse(range: &str, len: u64) -> Option<(u64, u64)> {
    let (a, b) = range.trim().strip_prefix("bytes=")?.split(',').next()?.trim().split_once('-')?;
    let (from, to) = match (a.trim(), b.trim()) {
        ("", n) => (len.saturating_sub(n.parse().ok().filter(|n| *n > 0)?), len.checked_sub(1)?),
        (a, "") => (a.parse().ok()?, len.checked_sub(1)?),
        (a, b) => (a.parse().ok()?, b.parse::<u64>().ok()?.min(len.checked_sub(1)?)),
    };
    (from <= to && from < len).then(|| (from, to.min(from + PIECE - 1)))
}

fn percent(s: &str) -> Option<String> {
    let mut out = Vec::with_capacity(s.len());
    let mut b = s.bytes();
    while let Some(c) = b.next() {
        if c == b'%' {
            let hex = |c: u8| (c as char).to_digit(16);
            out.push((hex(b.next()?)? * 16 + hex(b.next()?)?) as u8);
        } else {
            out.push(c);
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse("bytes=0-1", 100), Some((0, 1)));
        assert_eq!(parse("bytes=10-", 100), Some((10, 99)));
        assert_eq!(parse("bytes=-5", 100), Some((95, 99)));
        assert_eq!(parse("bytes=90-500", 100), Some((90, 99)));
        assert_eq!(parse("bytes=0-", 100 * PIECE), Some((0, PIECE - 1)));
        for bad in ["bytes=100-", "bytes=5-2", "bytes=-0", "bytes=a-b", "items=0-1", "bytes=-"] {
            assert_eq!(parse(bad, 100), None, "{bad}");
        }
        assert_eq!(parse("bytes=0-", 0), None);
        assert_eq!(percent("/a%20b%E5%BD%B1").as_deref(), Some("/a b影"));
        assert!(percent("%zz").is_none() && percent("%2").is_none() && percent("%ff").is_none());
    }

    #[test]
    fn only_the_librarys_videos() {
        assert!(video("/%2Fetc%2Fhosts").is_none() && video("").is_none());
        assert_eq!(reply("/%2Fetc%2Fhosts.mp4", None).status, 404);
    }
}
