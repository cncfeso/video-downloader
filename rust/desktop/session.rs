//! Single-writer desktop task state. Events are serialized over a private stdio pipe.
//! A completion is accepted only for the currently running attempt, never for a cancelled one.
use super::http::field;
use crate::{Problem, Result, ensure, links};
use serde_json::{Value as V, json};
use std::{
    fs::{self, OpenOptions},
    io,
    path::{Path, PathBuf},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;

fn now() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_default()
}
fn millis() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}
fn active(job: &V) -> bool {
    matches!(field(job, "status"), "queued" | "running" | "paused") || job["retryAt"].is_number()
}
fn checked_folder(job: &V, create: bool) -> Result<PathBuf> {
    let dir = Path::new(field(job, "directory"));
    let id = field(job, "id");
    ensure(
        dir.is_absolute() && Uuid::try_parse(id).is_ok() && id.len() == 36,
        "任务路径无效，请重新解析。",
    )?;
    if create {
        fs::create_dir_all(dir)?;
    }
    let mut child = dir.to_path_buf();
    for component in [".galaxy", id] {
        child.push(component);
        if create
            && let Err(e) = fs::create_dir(&child)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e.into());
        }
        let meta = fs::symlink_metadata(&child)?;
        ensure(
            meta.is_dir() && !meta.is_symlink(),
            "无法使用当前下载临时目录。",
        )?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure(
                meta.file_attributes() & 0x400 == 0,
                "下载临时目录不能是重定向目录。",
            )?;
        }
    }
    Ok(child)
}
fn known(name: &str) -> bool {
    // Keep support for the earlier downloader's media.mp4.part and fragment names.
    if (name.starts_with("media.") || name.starts_with("media-")) && name.len() > 6 {
        return name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
    }
    crate::transfer::scratch_file(name)
}
fn cleanup(job: &V) {
    let Ok(dir) = checked_folder(job, false) else {
        return;
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let mut files = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { return };
        if !entry.file_type().is_ok_and(|ft| ft.is_file())
            || !known(&entry.file_name().to_string_lossy())
        {
            return;
        }
        files.push(entry.path());
    }
    for file in files {
        let _ = fs::remove_file(file);
    }
    let _ = fs::remove_dir(&dir);
    if let Some(parent) = dir.parent() {
        let _ = fs::remove_dir(parent);
    }
}
// Publish without overwriting any prior file. Hard links are atomic on NTFS/APFS. Where
// unsupported, create the target exclusively and remove only our own copy on failure.
fn publish(job: &V, file: &Path, date: &str) -> Result<PathBuf> {
    let private = checked_folder(job, false)?;
    ensure(
        file.parent() == Some(&private)
            && file.file_stem().and_then(|v| v.to_str()) == Some("media")
            && fs::symlink_metadata(file)?.is_file(),
        "无法确认下载文件的位置。",
    )?;
    let ext = file
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    ensure(
        matches!(ext, "mp4" | "m4v" | "mov" | "mkv" | "webm"),
        "无法确认视频格式。",
    )?;
    let mut base = super::naming::basename(job, date);
    while base.len() > 150 {
        base.pop();
    }
    let dir = Path::new(field(job, "directory"));
    for i in 1..=100000 {
        let target = dir.join(if i == 1 {
            format!("{base}.{ext}")
        } else {
            format!("{base} ({i}).{ext}")
        });
        match fs::hard_link(file, &target) {
            Ok(()) => return Ok(target),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => {
                let mut input = fs::File::open(file)?;
                let mut output = match OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&target)
                {
                    Ok(o) => o,
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(e.into()),
                };
                let copy = io::copy(&mut input, &mut output).and_then(|_| output.sync_all());
                drop(output);
                if let Err(e) = copy {
                    let _ = fs::remove_file(&target);
                    return Err(e.into());
                }
                return Ok(target);
            }
        }
    }
    Err(Problem::new("同名文件过多，请更换保存位置。"))
}
fn create_job(q: &V) -> Result<V> {
    let result = &q["result"];
    let sel = &q["selection"];
    let item = &result["items"][0];
    ensure(
        result["id"] == sel["resultId"] && result["id"].is_string(),
        "解析结果已失效，请重新解析。",
    )?;
    ensure(
        sel["itemIds"] == json!([item["id"]])
            && sel["kinds"] == json!(["video"])
            && item["kind"] == "video",
        "请重新选择视频。",
    )?;
    ensure(item["wall"].is_null(), "此作品受访问限制，无法下载。")?;
    let fmt = item["formats"]
        .as_array()
        .and_then(|fs| {
            fs.iter()
                .find(|f| f["id"] == sel["format"] && f["audioOnly"] != true)
        })
        .ok_or_else(|| Problem::new("清晰度已失效，请重新解析。"))?;
    let settings = &q["settings"];
    let mut dir = PathBuf::from(field(settings, "downloadDirectory"));
    ensure(dir.is_absolute(), "请选择有效的保存位置。")?;
    if settings["organizeByPlatform"] == true {
        dir.push(links::filename(field(result, "platform"), 50));
    }
    if settings["organizeByChannel"] == true
        && let Some(author) = item["channel"]
            .as_str()
            .or_else(|| item["author"].as_str())
            .filter(|a| !a.is_empty())
    {
        dir.push(links::filename(author, 50));
    }
    let mut job = json!({"id":Uuid::new_v4().to_string(),"namingVersion":2,"status":"queued","url":result["url"],
        "itemId":item["id"],"title":item["title"],"platform":result["platform"],"method":result["method"],
        "format":fmt["id"],"strictFormat":true,"expectedVideo":{},"single":true,"kind":"video","audioOnly":false,
        "createdAt":now(),"directory":dir,"workMode":"download","filenameTemplate":settings["filenameTemplate"],
        "customFilenameTemplate":settings["customFilenameTemplate"],"progress":0,"files":[],"logs":[],"attempts":0,
        "outputFormat":"original","outputResolution":"original","subtitles":"off","includeSubtitles":false});
    for k in [
        "mediaId",
        "authorId",
        "author",
        "channel",
        "artist",
        "publishedAt",
    ] {
        if !item[k].is_null() {
            job[k] = item[k].clone();
        }
    }
    for k in ["source", "height"] {
        if !fmt[k].is_null() {
            job["expectedVideo"][k] = fmt[k].clone();
        }
    }
    Ok(job)
}
fn chosen(job: &V, item: &V) -> Result<String> {
    let fs = item["formats"].as_array().ok_or_else(Problem::malformed)?;
    let id = field(job, "format");
    let expected = &job["expectedVideo"];
    let compatible = |f: &&V| {
        f["audioOnly"] != true
            && (expected["height"].is_null() || expected["height"] == f["height"])
            && (expected["source"].is_null() || expected["source"] == f["source"])
            && (f["source"] != "watermarked" || expected["source"] == "watermarked")
    };
    let selected = fs
        .iter()
        .filter(compatible)
        .find(|f| f["id"] == id || id == "best")
        .or_else(|| {
            // v1.1.1 named progressive downloads after their extension, and HLS by bandwidth.
            // Reuse a single unambiguous equivalent, never fall back to a different tier.
            if job["rustEngine"] == true {
                return None;
            }
            let mut candidates = fs.iter().filter(compatible).filter(|f| {
                (matches!(id, "mp4" | "http" | "https" | "0" | "hls") && fs.len() == 1)
                    || (expected["height"].is_number() && expected["height"] == f["height"])
            });
            let first = candidates.next()?;
            candidates.next().is_none().then_some(first)
        })
        .ok_or_else(|| Problem::new("原清晰度已失效，请重新解析并选择清晰度。").code("format"))?;
    ensure(
        item["wall"].is_null() && item["kind"] == "video",
        "作品不可用或受到访问限制。",
    )?;
    Ok(field(selected, "id").into())
}

#[derive(Default)]
pub struct App {
    jobs: Vec<V>,
    running: String,
    ticket: String,
    stopping: bool,
}
impl App {
    fn visible(&self) -> Option<usize> {
        self.jobs
            .iter()
            .position(|j| matches!(field(j, "status"), "running" | "queued"))
            .or_else(|| self.jobs.iter().position(active))
            .or_else(|| (!self.jobs.is_empty()).then_some(0))
    }
    fn reply(&self, more: V) -> Result<V> {
        let mut result = more;
        result["jobs"] = json!(self.jobs);
        result["visible"] = json!(self.visible());
        Ok(result)
    }
    fn index(&self, q: &V) -> Result<usize> {
        self.visible()
            .filter(|&i| self.jobs[i]["id"] == q["id"])
            .ok_or_else(|| Problem::new("找不到此下载任务。"))
    }
    pub fn apply(&mut self, q: V) -> Result<V> {
        match field(&q, "op") {
            "normalize" => return Ok(json!({"url":links::normalize(field(&q,"input"), false)?})),
            "restore" => {
                self.jobs = serde_json::from_value(q["jobs"].clone())?;
                for j in &mut self.jobs {
                    if let Some(o) = j.as_object_mut() {
                        o.remove("retryAt");
                        o.remove("cleaning");
                    }
                    if j["status"] == "running" {
                        j["status"] = json!("paused");
                    }
                    if j["status"] == "cancelled" && j["namingVersion"] == 2 {
                        cleanup(j);
                    }
                }
            }
            "enqueue" => {
                if self.jobs.iter().any(active) || !self.running.is_empty() {
                    return self.reply(json!({"added":0}));
                }
                let mut job = create_job(&q)?;
                job["rustEngine"] = json!(true);
                self.jobs.insert(0, job);
                return self.reply(json!({"added":1}));
            }
            "action" => {
                let index = self.index(&q)?;
                let j = &mut self.jobs[index];
                let running = field(j, "id") == self.running;
                match field(&q, "action") {
                    "cancel" | "pause" => {
                        ensure(active(j), "任务已经结束。")?;
                        let cancel = q["action"] == "cancel";
                        j["status"] = json!(if cancel { "cancelled" } else { "paused" });
                        j["retryAt"] = V::Null;
                        j["error"] = V::Null;
                        if running {
                            j["cleaning"] = json!(true);
                        } else if cancel {
                            cleanup(j);
                            j["progress"] = json!(0);
                        }
                        return self.reply(json!({"abort":running}));
                    }
                    "retry" | "resume" => {
                        ensure(
                            !running
                                && matches!(field(j, "status"), "cancelled" | "paused" | "failed"),
                            "当前任务无法重试。",
                        )?;
                        j["retryAt"] = V::Null;
                        j["error"] = V::Null;
                        j["attempts"] = json!(0);
                        j["status"] = json!("queued");
                    }
                    _ => return Err(Problem::malformed()),
                }
            }
            "pump" => {
                if self.stopping || !self.running.is_empty() {
                    return self.reply(json!({}));
                }
                let Some(index) = self.visible() else {
                    return self.reply(json!({}));
                };
                let j = &mut self.jobs[index];
                if j["retryAt"].as_i64().is_some_and(|t| t <= millis()) {
                    j["retryAt"] = V::Null;
                    j["status"] = json!("queued");
                }
                if j["status"] == "queued" {
                    let folder = match checked_folder(j, true) {
                        Ok(dir) => dir,
                        Err(e) => {
                            j["status"] = json!("failed");
                            j["error"] = json!(e.message);
                            return self.reply(json!({}));
                        }
                    };
                    self.running = field(j, "id").into();
                    self.ticket = Uuid::new_v4().to_string();
                    j["status"] = json!("running");
                    j["error"] = V::Null;
                    return self.reply(json!({"run":{"ticket":self.ticket,"dir":folder}}));
                }
            }
            "select" => {
                let index = self.index(&q)?;
                ensure(
                    q["ticket"] == self.ticket
                        && !self.running.is_empty()
                        && self.jobs[index]["status"] == "running",
                    "下载已取消。",
                )?;
                return Ok(json!({"format":chosen(&self.jobs[index],&q["item"])?}));
            }
            "settle" => {
                ensure(
                    !self.running.is_empty() && q["ticket"] == self.ticket,
                    "下载已结束。",
                )?;
                let index = self
                    .jobs
                    .iter()
                    .position(|j| j["id"] == self.running)
                    .ok_or_else(Problem::malformed)?;
                self.running.clear();
                self.ticket.clear();
                let j = &mut self.jobs[index];
                j["cleaning"] = V::Null;
                if j["status"] == "cancelled" {
                    cleanup(j);
                    j["progress"] = json!(0);
                } else if j["status"] == "running" {
                    if let Some(file) = q["file"].as_str() {
                        match publish(j, Path::new(file), field(&q, "localDate")) {
                            Ok(target) => {
                                j["files"] = json!([target]);
                                j["progress"] = json!(1);
                                j["status"] = json!("completed");
                                j["completedAt"] = json!(now());
                                j["attempts"] = json!(0);
                                cleanup(j);
                                return self.reply(json!({"completed":true}));
                            }
                            Err(e) => {
                                j["error"] = json!(e.message);
                                j["status"] = json!("failed");
                            }
                        }
                    } else {
                        j["status"] = json!("failed");
                        j["error"] = q["error"].clone();
                        let n = j["attempts"].as_u64().unwrap_or_default();
                        if q["retry"] == true && n < 2 {
                            j["attempts"] = json!(n + 1);
                            j["retryAt"] = json!(millis() + if n == 0 { 20_000 } else { 60_000 });
                        }
                    }
                }
            }
            "stop" => {
                self.stopping = true;
                for j in &mut self.jobs {
                    if active(j) {
                        j["status"] = json!("paused");
                        j["retryAt"] = V::Null;
                        j["cleaning"] = V::Null;
                    }
                }
            }
            _ => return Err(Problem::malformed()),
        }
        self.reply(json!({}))
    }
}
