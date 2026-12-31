//! Bounded streaming, validator-bound continuation and atomic HLS checkpoints.
//! The resume file contains only digests and counters. Fragment bytes are synced before
//! committing their count. Any tail from an interrupted append is discarded on restart.
use crate::{Host, Media, Problem, Result, Variant, ensure, hls, media};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    time::Instant,
};

#[derive(Default, Serialize, Deserialize)]
struct Cursor {
    identity: String,
    validator: String,
    bytes: u64,
    total: u64,
    parts: usize,
}
fn digest(data: &str) -> String {
    format!("{:x}", Sha256::digest(data.as_bytes()))
}
fn load(file: &Path, id: String) -> Cursor {
    if let Ok(raw) = fs::read(file)
        && let Ok(saved) = serde_json::from_slice::<Cursor>(&raw)
        && saved.identity == id
    {
        return saved;
    }
    Cursor {
        identity: id,
        ..Cursor::default()
    }
}
fn save(file: &Path, state: &Cursor) -> Result<()> {
    let tmp = file.with_added_extension("tmp");
    let mut f = File::create(&tmp)?;
    f.write_all(&serde_json::to_vec(state)?)?;
    f.sync_data()?;
    drop(f);
    fs::rename(tmp, file)?;
    Ok(())
}
fn retry<T>(host: &mut dyn Host, mut f: impl FnMut(&mut dyn Host) -> Result<T>) -> Result<T> {
    let mut attempts = 0;
    loop {
        host.checkpoint()?;
        match f(host) {
            Err(e) if e.code == "interrupted" => continue,
            Err(e) if host.mobile() && e.retry && attempts < 2 => {
                let seconds = if attempts == 0 { 2 } else { 5 };
                attempts += 1;
                host.report(&format!("连接中断，{seconds} 秒后重试"), 0, 0)?;
                host.call(json!({"op":"wait","seconds":seconds}))?;
            }
            other => return other,
        }
    }
}

struct Piece<'a> {
    url: &'a str,
    alternate: &'a str,
    span: Option<(u64, u64)>,
    expected: u64,
    validator: &'a str,
    label: &'a str,
    index: usize,
    count: usize,
}
impl Piece<'_> {
    fn progress(&self, host: &mut dyn Host, pos: u64, expected: u64) -> Result<()> {
        if self.count == 0 {
            host.report(self.label, pos, expected)
        } else {
            let partial = pos
                .saturating_mul(1000)
                .checked_div(expected)
                .unwrap_or(0)
                .min(1000);
            host.report(
                self.label,
                self.index as u64 * 1000 + partial,
                self.count as u64 * 1000,
            )
        }
    }
}

fn read_range(value: &str) -> Result<(u64, u64, u64)> {
    let nums: Vec<u64> = value
        .strip_prefix("bytes ")
        .ok_or_else(Problem::incomplete)?
        .split(['-', '/'])
        .map(|s| s.parse().map_err(|_| Problem::incomplete()))
        .collect::<Result<_>>()?;
    if nums.len() != 3 || nums[1] < nums[0] || nums[1] >= nums[2] {
        return Err(Problem::incomplete());
    }
    Ok((nums[0], nums[1], nums[2]))
}

fn copy(
    host: &mut dyn Host,
    media: &Media,
    dest: &Path,
    part: Piece<'_>,
    buf: &mut [u8],
) -> Result<()> {
    let state = dest.with_added_extension("resume");
    let mut alternate = false;
    retry(host, |host| {
        loop {
            let result = (|| -> Result<()> {
                let url = if alternate { part.alternate } else { part.url };
                let mut cursor = load(&state, digest(url));
                let size = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
                let mut offset =
                    if part.count == 0 && !cursor.validator.is_empty() && size < cursor.total {
                        size
                    } else {
                        0
                    };
                loop {
                    let range = if let Some((start, n)) = part.span {
                        format!("bytes={start}-{}", start + n - 1)
                    } else if offset > 0 {
                        format!("bytes={offset}-")
                    } else {
                        String::new()
                    };
                    let head = match host.open(url, &media.agent, &media.referer, &range, false) {
                        Ok(h) => h,
                        Err(e) if e.code == "416" && offset > 0 => {
                            offset = 0;
                            continue;
                        }
                        Err(e) => return Err(e),
                    };
                    if head.code == 206
                        && offset > 0
                        && (head.validator.is_empty()
                            || digest(&head.validator) != cursor.validator
                            || head.total() != cursor.total)
                    {
                        host.close();
                        offset = 0;
                        continue;
                    }
                    let result = (|| -> Result<()> {
                        ensure(
                            !["text/html", "application/json", "mpegurl"]
                                .iter()
                                .any(|s| head.mime.contains(s)),
                            "该链接没有返回视频数据，请重新解析。",
                        )?;
                        let mut expected = head.total();
                        if head.code == 206 {
                            let (first, last, full) = read_range(&head.range)?;
                            let (start, len) =
                                part.span.unwrap_or((offset, full.saturating_sub(offset)));
                            if first != start
                                || last - first + 1 != len
                                || head.length > 0 && head.length as u64 != len
                            {
                                return Err(Problem::incomplete());
                            }
                            if part.span.is_some() {
                                expected = len;
                            }
                        } else {
                            ensure(
                                head.code == 200 && part.span.is_none(),
                                "来源未提供所需的数据范围。",
                            )?;
                            offset = 0;
                        }
                        if !alternate
                            && ((part.expected > 0 && expected > 0 && part.expected != expected)
                                || (!part.validator.is_empty()
                                    && !head.validator.is_empty()
                                    && part.validator != head.validator))
                        {
                            return Err(Problem::new(
                                "视频来源已变化，已停止保存。请重新解析链接。",
                            )
                            .code("changed"));
                        }
                        if expected > offset
                            && let Some(dir) = dest.parent()
                        {
                            host.space(dir, expected - offset)?;
                        }
                        let mut output = OpenOptions::new()
                            .write(true)
                            .create(true)
                            .append(offset != 0)
                            .truncate(offset == 0)
                            .open(dest)?;
                        if part.count == 0 {
                            cursor.total = expected;
                            cursor.validator = if head.validator.is_empty() {
                                String::new()
                            } else {
                                digest(&head.validator)
                            };
                            save(&state, &cursor)?;
                        }
                        let mut pos = offset;
                        let mut last = Instant::now();
                        part.progress(host, pos, expected)?;
                        loop {
                            host.checkpoint()?;
                            let n = host.read(buf)?;
                            if n == 0 {
                                break;
                            }
                            if n > buf.len() {
                                return Err(Problem::incomplete());
                            }
                            pos = pos.checked_add(n as u64).ok_or_else(Problem::incomplete)?;
                            if expected > 0 && pos > expected {
                                return Err(Problem::incomplete());
                            }
                            output.write_all(&buf[..n])?;
                            if last.elapsed().as_millis() >= 230 {
                                part.progress(host, pos, expected)?;
                                last = Instant::now();
                            }
                        }
                        output.flush()?;
                        if pos == 0
                            || expected > 0 && pos != expected
                            || !alternate && part.expected > 0 && pos != part.expected
                        {
                            return Err(Problem::incomplete());
                        }
                        part.progress(host, pos, pos)?;
                        Ok(())
                    })();
                    host.close();
                    return result;
                }
            })();
            if let Err(e) = &result
                && !alternate
                && !part.alternate.is_empty()
                && part.alternate != part.url
                && !matches!(
                    e.code.as_str(),
                    "interrupted" | "changed" | "ENOSPC" | "EACCES"
                )
            {
                alternate = true;
                continue;
            }
            break result;
        }
    })
}

fn playlist(
    host: &mut dyn Host,
    m: &Media,
    url: &str,
    dest: &Path,
    audio: bool,
    buf: &mut [u8],
) -> Result<hls::Playlist> {
    let list = retry(host, |host| {
        let (head, text) = host.text(url, &m.agent, &m.referer, false)?;
        hls::parse(&text, &head.url, host.mobile())
    })?;
    let state = dest.with_added_extension("playlist");
    let id = digest(&format!("{:?}", list));
    let mut cursor = load(&state, id);
    let mut out = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(dest)?;
    if cursor.parts > list.parts.len() || cursor.bytes > out.metadata()?.len() {
        cursor.parts = 0;
        cursor.bytes = 0;
    }
    // Windows append-only handles cannot truncate an uncommitted tail.
    out.set_len(cursor.bytes)?;
    std::io::Seek::seek(&mut out, std::io::SeekFrom::Start(cursor.bytes))?;
    let tmp = dest.with_added_extension("fragment");
    let count = list.parts.len();
    for (index, entry) in list.parts.iter().enumerate().skip(cursor.parts) {
        let label = format!("正在下载片段 {}/{count}", index + 1);
        copy(
            host,
            m,
            &tmp,
            Piece {
                url: &entry.url,
                alternate: "",
                span: entry.span,
                expected: 0,
                validator: "",
                label: &label,
                index,
                count,
            },
            buf,
        )?;
        host.checkpoint()?;
        media::check_part(&tmp, list.mp4, index == 0, audio, host, buf)?;
        let mut part = File::open(&tmp)?;
        let size = part.metadata()?.len();
        let appended = std::io::copy(&mut part, &mut out)?;
        drop(part);
        if appended != size {
            return Err(Problem::incomplete());
        }
        out.sync_data()?;
        cursor.bytes += size;
        cursor.parts = index + 1;
        save(&state, &cursor)?;
        fs::remove_file(&tmp)?;
    }
    Ok(list)
}

pub(crate) fn scratch_file(name: &str) -> bool {
    if name == "complete.mp4" {
        return true;
    }
    ["video.part", "audio.part"].iter().any(|p| {
        matches!(
            name.strip_prefix(p),
            Some("" | ".resume" | ".resume.tmp" | ".playlist" | ".playlist.tmp" | ".fragment")
        )
    })
}

// A paused job can sit in a user-selected directory between launches. Never reuse
// a file redirected to another location, including a second link to an existing file.
fn check_workspace(dir: &Path) -> Result<()> {
    const MESSAGE: &str = "下载临时文件已变化，请取消任务并重新解析。";
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if !scratch_file(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let meta = fs::symlink_metadata(entry.path())?;
        ensure(meta.is_file(), MESSAGE)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            ensure(meta.nlink() == 1, MESSAGE)?;
        }
        #[cfg(windows)]
        {
            use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
            use windows_sys::Win32::Storage::FileSystem::{
                BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
                GetFileInformationByHandle,
            };
            ensure(
                meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
                MESSAGE,
            )?;
            let f = File::open(entry.path())?;
            let mut info = BY_HANDLE_FILE_INFORMATION::default();
            // SAFETY: the file handle remains open for the duration of this synchronous call.
            let ok = unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) };
            ensure(ok != 0 && info.nNumberOfLinks == 1, MESSAGE)?;
        }
    }
    Ok(())
}

/// Only a validated private file can be handed to the OS for publication.
pub fn download(host: &mut dyn Host, m: &Media, v: &Variant, dir: &Path) -> Result<PathBuf> {
    fs::create_dir_all(dir)?;
    check_workspace(dir)?;
    host.checkpoint()?;
    host.space(dir, v.bytes.saturating_mul(2))?;
    let mut buf = vec![0u8; 128 * 1024];
    let video = dir.join("video.part");
    let audio = dir.join("audio.part");
    let split = !v.audio.is_empty();
    let mut list = None;
    if v.hls {
        list = Some(playlist(host, m, &v.url, &video, false, &mut buf)?);
    } else {
        copy(
            host,
            m,
            &video,
            Piece {
                url: &v.url,
                alternate: &v.alternate,
                span: None,
                expected: v.exact_bytes,
                validator: &v.validator,
                label: if split {
                    "正在下载画面"
                } else {
                    "正在下载视频"
                },
                index: 0,
                count: 0,
            },
            &mut buf,
        )?;
    }
    if split {
        if v.audio_hls {
            playlist(host, m, &v.audio, &audio, true, &mut buf)?;
        } else {
            copy(
                host,
                m,
                &audio,
                Piece {
                    url: &v.audio,
                    alternate: &v.audio_alternate,
                    span: None,
                    expected: 0,
                    validator: "",
                    label: "正在下载声音",
                    index: 0,
                    count: 0,
                },
                &mut buf,
            )?;
        }
    }
    host.checkpoint()?;
    let target = assemble(host, dir, v, list.as_ref()).inspect_err(|error| {
        // A container can pass the cheap checks and still fail to remux. Once
        // assembly has failed we cannot assume any completed track is reusable.
        if (v.hls || v.audio_hls)
            && !matches!(
                error.code.as_str(),
                "interrupted" | "cancelled" | "ENOSPC" | "EACCES"
            )
        {
            let _ = fs::remove_file(dir.join("video.part.playlist"));
            let _ = fs::remove_file(dir.join("audio.part.playlist"));
        }
    })?;
    host.checkpoint()?;
    if host.mobile() {
        host.space(dir, fs::metadata(&target)?.len())?;
    }
    Ok(target)
}

fn assemble(
    host: &mut dyn Host,
    dir: &Path,
    v: &Variant,
    list: Option<&hls::Playlist>,
) -> Result<PathBuf> {
    let video = dir.join("video.part");
    let audio = dir.join("audio.part");
    let split = !v.audio.is_empty();
    let ext = match v.ext.as_str() {
        "webm" | "mkv" | "mov" | "m4v" if !v.hls && !split => &v.ext,
        _ => "mp4",
    };
    let target = if split || v.hls {
        host.report(
            if split {
                "正在合并音视频"
            } else {
                "正在合并片段"
            },
            0,
            0,
        )?;
        let bytes = fs::metadata(&video)?.len()
            + if split {
                fs::metadata(&audio)?.len()
            } else {
                0
            };
        host.space(dir, bytes)?;
        let target = dir.join("complete.mp4");
        host.call(json!({
            "op": "combine",
            "video": video,
            "audio": split.then_some(&audio),
            "output": target,
            "ts": list.is_some_and(|l| !l.mp4),
        }))?;
        target
    } else {
        video
    };
    host.checkpoint()?;
    host.report("正在检查视频", 0, 0)?;
    if ext == "mp4" || ext == "mov" || ext == "m4v" {
        media::boxes(&target, media::Kind::Movie, host)?;
    }
    let (seconds, rounded) = list.map(|v| (v.seconds, v.rounded)).unwrap_or_default();
    host.call(json!({
        "op": "verify",
        "file": target,
        "audio": split,
        "seconds": seconds,
        "rounded": rounded,
    }))?;
    Ok(target)
}
