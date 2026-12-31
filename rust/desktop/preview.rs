//! Generate bounded, local-only preview clips. The renderer sees a short-lived handle.
use super::{
    http::{Desktop, field},
    source, tools,
};
use crate::{Host, Media, Result, ensure, hls, links};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::Write,
    path::Path,
};

fn prefix(
    net: &mut Desktop,
    media: &Media,
    url: &str,
    playlist: bool,
    file: &Path,
    limit: u64,
) -> Result<()> {
    let mut out = File::create(file)?;
    let mut remaining = limit;
    let mut buffer = vec![0; 64 * 1024];
    let parts = if playlist {
        let (head, text) = net.text(url, &media.agent, &media.referer, false)?;
        hls::parse(&text, &head.url, false)?.parts
    } else {
        vec![hls::Part {
            url: url.into(),
            span: None,
        }]
    };
    for part in parts.into_iter().take(12) {
        if remaining == 0 {
            break;
        }
        let (start, n) = part.span.unwrap_or((0, remaining));
        let mut left = n.min(remaining);
        let range = format!("bytes={start}-{}", start + left - 1);
        let response = net.open(&part.url, &media.agent, &media.referer, &range, false)?;
        ensure(
            (start == 0 || response.code == 206) && !response.mime.contains("html"),
            "无法读取预览片段。",
        )?;
        while left > 0 {
            let cap = (left as usize).min(buffer.len());
            let n = net.read(&mut buffer[..cap])?;
            if n == 0 {
                break;
            }
            out.write_all(&buffer[..n])?;
            left -= n as u64;
            remaining -= n as u64;
        }
        net.close();
    }
    ensure(remaining < limit, "视频没有可预览的画面。")
}

pub fn create(q: &Value) -> Result<Value> {
    let dir = Path::new(field(q, "output"));
    ensure(
        dir.is_absolute()
            && dir
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with("preview-"))
            && fs::symlink_metadata(dir)?.is_dir(),
        "无效的预览文件夹。",
    )?;
    let video = dir.join("video.mp4");
    let audio = dir.join("audio.m4a");
    let out = dir.join("preview.mp4");
    let ffmpeg = Path::new(field(q, "ffmpeg"));
    let (split, transcode) = if q["operation"] == "preview-files" {
        (q["split"] == true, q["transcode"] == true)
    } else {
        ensure(q["info"]["extractor"] == "rust", "无法确认预览来源。")?;
        let mut net = Desktop::new(q)?;
        let (m, v) = source::select(q, &mut net)?;
        ensure(links::checked(&v.url, false).is_ok(), "视频来源不受支持。")?;
        prefix(&mut net, &m, &v.url, v.hls, &video, 12 * 1024 * 1024)?;
        if !v.audio.is_empty() {
            prefix(&mut net, &m, &v.audio, v.audio_hls, &audio, 3 * 1024 * 1024)?;
        }
        (!v.audio.is_empty(), true)
    };
    let mut cmd = tools::command(ffmpeg);
    cmd.args(["-nostdin", "-v", "error", "-hide_banner", "-y"]);
    tools::local(&mut cmd, &video);
    if split {
        tools::local(&mut cmd, &audio);
    }
    cmd.args([
        "-t",
        "24",
        "-map",
        "0:V:0",
        "-map",
        if split { "1:a:0" } else { "0:a:0?" },
    ]);
    if transcode {
        cmd.args([
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-threads",
            "3",
            "-vf",
            r"scale=-2:min(720\,ih)",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
        ]);
    } else {
        cmd.args(["-c", "copy"]);
    }
    cmd.args(["-movflags", "+faststart", "-fs", "25165824"])
        .arg(&out);
    ensure(
        cmd.status()?.success() && out.metadata()?.len() > 1024,
        "无法播放此预览，请重试。",
    )?;
    Ok(json!({"clip":true}))
}
