use crate::{Problem, Result, ensure};
use serde_json::{Value, json};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

pub fn command(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.stdin(Stdio::null()).stderr(Stdio::null());
    cmd
}
fn probe_path(ffmpeg: &Path) -> PathBuf {
    ffmpeg.with_file_name(if cfg!(windows) {
        "ffprobe.exe"
    } else {
        "ffprobe"
    })
}
pub(super) fn local(cmd: &mut Command, path: &Path) {
    // Forbid network input and playlist demuxers even if the file has a misleading extension.
    cmd.args([
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        "mov,matroska,webm,mpegts,aac,mp3,ac3,eac3,flv,ogg,avi,mpeg,h264,hevc",
        "-i",
    ])
    .arg(path);
}
pub fn inspect(ffmpeg: &Path, file: &Path) -> Result<Value> {
    let mut cmd = command(&probe_path(ffmpeg));
    cmd.args(["-v","error","-show_entries","stream=codec_type,codec_name,duration,width,height:stream_disposition=attached_pic:format=duration","-of","json"]);
    local(&mut cmd, file);
    let result = cmd.output()?;
    if !result.status.success() {
        return Err(Problem::incomplete());
    }
    let info: Value = serde_json::from_slice(&result.stdout)?;
    let streams = info["streams"].as_array().ok_or_else(Problem::incomplete)?;
    let v = streams
        .iter()
        .find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"] != 1);
    let audio = streams.iter().any(|s| s["codec_type"] == "audio");
    let seconds = v
        .and_then(|s| s["duration"].as_str())
        .or_else(|| info["format"]["duration"].as_str())
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.);
    Ok(
        json!({"video":v.is_some(),"audio":audio,"durationSeconds":seconds,"width":v.map(|s|&s["width"]),"height":v.map(|s|&s["height"])}),
    )
}
pub fn combine(ffmpeg: &Path, video: &Path, audio: Option<&Path>, out: &Path) -> Result<()> {
    let mut cmd = command(ffmpeg);
    cmd.args(["-nostdin", "-hide_banner", "-v", "error", "-xerror", "-y"]);
    local(&mut cmd, video);
    if let Some(a) = audio {
        local(&mut cmd, a);
    }
    cmd.args([
        "-map",
        "0:V:0",
        "-map",
        if audio.is_some() { "1:a:0" } else { "0:a:0?" },
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
    ])
    .arg(out);
    if !cmd.status()?.success() {
        return Err(
            Problem::network("视频片段缺失或音视频合并失败，请检查文件完整性后重试。")
                .code("incomplete"),
        );
    }
    Ok(())
}
pub fn verify(ffmpeg: &Path, file: &Path, audio: bool, seconds: f64, rounded: u64) -> Result<()> {
    let info = inspect(ffmpeg, file)?;
    ensure(
        info["video"] == true && (!audio || info["audio"] == true),
        "文件缺少视频或音频轨道，已停止保存。",
    )?;
    let duration = info["durationSeconds"].as_f64().unwrap_or_default();
    if seconds > 0.0 && duration + 0.5 + rounded as f64 * 0.5 < seconds {
        return Err(Problem::incomplete());
    }
    let mut cmd = command(ffmpeg);
    cmd.args([
        "-nostdin",
        "-hide_banner",
        "-v",
        "error",
        "-xerror",
        "-abort_on",
        "empty_output_stream",
    ]);
    local(&mut cmd, file);
    cmd.args([
        "-map", "0:V:0", "-map", "0:a?", "-c", "copy", "-f", "null", "-",
    ]);
    if !cmd.status()?.success() {
        return Err(Problem::incomplete());
    }
    Ok(())
}
