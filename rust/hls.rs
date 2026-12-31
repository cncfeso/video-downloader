//! A playlist is accepted in full before any fragment is written. ENDLIST is not a terminator.
use crate::{Host, Media, Problem, Result, Variant, ensure, links};
use regex::Regex;
use std::{collections::HashMap, sync::LazyLock};
use url::Url;

#[derive(Default, Debug)]
pub struct Playlist {
    pub parts: Vec<Part>,
    pub seconds: f64,
    pub rounded: u32,
    pub mp4: bool,
}
#[derive(Debug)]
pub struct Part {
    pub url: String,
    pub span: Option<(u64, u64)>,
}
type Attributes<'a> = HashMap<&'a str, &'a str>;

fn attrs(line: &str) -> Attributes<'_> {
    static KV: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?:^|,)\s*([A-Z0-9-]+)=("[^"]*"|[^,]+)"#).unwrap());
    let raw = line.split_once(':').map(|s| s.1).unwrap_or_default();
    KV.captures_iter(raw)
        .map(|c| {
            (
                c.get(1).unwrap().as_str(),
                c.get(2).unwrap().as_str().trim_matches('"'),
            )
        })
        .collect()
}
fn address(base: &Url, part: &str, mobile: bool) -> Result<String> {
    Ok(links::checked(base.join(part)?.as_str(), mobile)?.into())
}
fn lines(text: &str) -> Result<Vec<&str>> {
    let rows: Vec<_> = text
        .trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    ensure(
        rows.first() == Some(&"#EXTM3U"),
        "播放列表失效，请重新解析。",
    )?;
    for row in &rows {
        if row.starts_with("#EXT-X-SESSION-KEY:")
            || row.starts_with("#EXT-X-KEY:") && *row != "#EXT-X-KEY:METHOD=NONE"
        {
            return Err(Problem::new("这是加密播放列表，无法保存。").code("encrypted"));
        }
        ensure(
            !row.starts_with("#EXT-X-GAP")
                && *row != "#EXT-X-DISCONTINUITY"
                && !row.starts_with("#EXT-X-SKIP:"),
            "暂不支持这种分段格式。",
        )?;
    }
    Ok(rows)
}
fn span(raw: &str, prev: Option<&Part>, url: &str) -> Result<(u64, u64)> {
    let mut split = raw.split('@');
    let len = split
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|n| *n > 0)
        .ok_or_else(Problem::malformed)?;
    let offset = match split.next() {
        Some(s) => s.parse().ok(),
        None => prev
            .filter(|p| p.url == url)
            .and_then(|p| p.span)
            .and_then(|(start, len)| start.checked_add(len)),
    }
    .ok_or_else(Problem::malformed)?;
    ensure(
        split.next().is_none() && offset.checked_add(len).is_some(),
        "字节范围无效，请重新解析。",
    )?;
    Ok((offset, len))
}
pub fn parse(raw: &str, base: &str, mobile: bool) -> Result<Playlist> {
    let base = links::checked(base, mobile)?;
    let mut list = Playlist::default();
    let (mut end, mut pending, mut range) = (false, false, None);
    for line in lines(raw)? {
        if line.starts_with("#EXT-X-MAP:") {
            let attr = attrs(line);
            ensure(list.parts.is_empty(), "暂不支持多段初始化的播放列表。")?;
            let url = address(
                &base,
                attr.get("URI")
                    .filter(|u| !u.is_empty())
                    .ok_or_else(Problem::malformed)?,
                mobile,
            )?;
            let span = attr
                .get("BYTERANGE")
                .map(|s| span(s, None, &url))
                .transpose()?;
            list.parts.push(Part { url, span });
            list.mp4 = true;
        } else if let Some(s) = line.strip_prefix("#EXTINF:") {
            ensure(!pending, "播放列表缺少视频片段，已停止保存。")?;
            let s = s.split(',').next().unwrap_or_default();
            let n = s.parse::<f64>().map_err(|_| Problem::malformed())?;
            ensure(
                n > 0.0 && n.is_finite() && (list.seconds + n).is_finite(),
                "播放列表中的片段时长无效。",
            )?;
            if !s.contains('.') {
                list.rounded += 1;
            }
            list.seconds += n;
            pending = true;
        } else if let Some(r) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            ensure(range.replace(r).is_none(), "字节范围无效，请重新解析。")?;
        } else if line == "#EXT-X-ENDLIST" {
            end = true;
        } else if line.starts_with("#EXT-X-STREAM-INF:") {
            return Err(Problem::new("原档位已失效，请重新选择清晰度。"));
        } else if !line.starts_with('#') {
            ensure(pending, "播放列表缺少片段时长，请重新解析。")?;
            ensure(
                list.parts.len() < if mobile { 5000 } else { 20000 },
                "播放列表过长，请选择较短的作品。",
            )?;
            let url = address(&base, line, mobile)?;
            let span = range
                .take()
                .map(|r| span(r, list.parts.last(), &url))
                .transpose()?;
            list.parts.push(Part { url, span });
            pending = false;
        }
    }
    ensure(end, "暂不支持直播，请选择已结束的点播视频。")?;
    ensure(
        !pending && range.is_none() && list.seconds > 0.0,
        "播放列表缺少视频片段，已停止保存。",
    )?;
    Ok(list)
}

pub fn variants(host: &mut dyn Host, m: &mut Media, url: &str) -> Result<()> {
    let (head, text) = host.text(url, &m.agent, &m.referer, false)?;
    let rows = lines(&text)?;
    let mobile = host.mobile();
    let base = links::checked(&head.url, mobile)?;
    if !rows.iter().any(|s| s.starts_with("#EXT-X-STREAM-INF:")) {
        let list = parse(&text, base.as_str(), mobile)?;
        m.seconds = list.seconds;
        let mut v = Variant::new(url.into(), 0, 0, 0);
        v.hls = true;
        v.label = "原视频  ·  HLS".into();
        v.id = "hls".into();
        m.formats.push(v);
        return Ok(());
    }
    let mut audio = HashMap::new();
    for row in rows.iter().filter(|s| s.starts_with("#EXT-X-MEDIA:")) {
        let attr = attrs(row);
        if attr.get("TYPE") == Some(&"AUDIO")
            && let Some(&id) = attr.get("GROUP-ID")
            && (!audio.contains_key(id) || attr.get("DEFAULT") == Some(&"YES"))
        {
            let uri = attr
                .get("URI")
                .map(|s| address(&base, s, mobile))
                .transpose()?
                .unwrap_or_default();
            audio.insert(id, uri);
        }
    }
    let mut next = None;
    for row in rows {
        if row.starts_with("#EXT-X-STREAM-INF:") {
            next = Some(attrs(row));
            continue;
        }
        if row.starts_with('#') {
            continue;
        }
        let Some(attr) = next.take() else { continue };
        let (w, h) = attr
            .get("RESOLUTION")
            .and_then(|r| r.split_once(['x', 'X']))
            .map(|(w, h)| (w.parse().unwrap_or(0), h.parse().unwrap_or(0)))
            .unwrap_or_default();
        let bw = attr
            .get("BANDWIDTH")
            .and_then(|b| b.parse::<u64>().ok())
            .unwrap_or_default()
            / 1000;
        let codecs = attr
            .get("CODECS")
            .copied()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if w == 0
            && !codecs.is_empty()
            && codecs.split(',').all(|c| {
                ["mp4a", "ac-3", "ec-3", "opus", "flac"]
                    .iter()
                    .any(|t| c.trim().starts_with(t))
            })
        {
            continue;
        }
        let mut v = Variant::new(address(&base, row, mobile)?, w, h, 0);
        v.id = format!("hls-{bw}");
        v.hls = true;
        if let Some(group) = attr.get("AUDIO") {
            let Some(adr) = audio.get(group) else {
                continue;
            };
            if !adr.is_empty() {
                if mobile {
                    continue;
                }
                v.audio = adr.clone();
                v.audio_hls = true;
            }
        }
        if w == 0 {
            v.label = if bw > 0 {
                format!("HLS · {bw} kbps")
            } else {
                "HLS 视频".into()
            };
        }
        if !m
            .formats
            .iter()
            .any(|x| x.url == v.url && x.audio == v.audio)
        {
            m.formats.push(v);
        }
        if m.formats.len() >= if mobile { 32 } else { 256 } {
            break;
        }
    }
    ensure(!m.formats.is_empty(), "此播放列表没有支持的视频档位。")
}
