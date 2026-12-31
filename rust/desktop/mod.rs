mod http;
mod naming;
mod preview;
mod session;
mod source;
mod tools;
use crate::{Problem, Result, VERSION, ensure, links, resolve, transfer};
use http::{Desktop, field};
use serde_json::{Value, json};
pub use session::App;
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

pub fn emit(event: Value) -> Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &event)?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

pub fn execute(q: Value) -> Result<Value> {
    let s = |k: &str| field(&q, k);
    match s("operation") {
        "version" => Ok(json!({"version":VERSION,"engine":"rust"})),
        "normalize" => Ok(json!({"url":links::normalize(s("url"),false)?})),
        "preview" | "preview-files" => preview::create(&q),
        "inspect" => tools::inspect(Path::new(s("ffmpeg")), Path::new(s("input"))),
        "extract" => {
            if q["info"].is_object() {
                return Ok(q["info"].clone());
            }
            let mut net = Desktop::new(&q)?;
            let url = links::checked(s("url"), false)?;
            let info = if links::site(&url) == links::DIRECT || q["manifest"] == true {
                resolve::direct(
                    &mut net,
                    &url,
                    field(&q["headers"], "Referer"),
                    field(&q["headers"], "User-Agent"),
                    q["manifest"] == true,
                )
            } else {
                resolve::resolve(&mut net, url.as_str(), false)
            };
            match info {
                Ok(mut media) => {
                    if !s("mediaTitle").is_empty() {
                        media.title = s("mediaTitle").into();
                    }
                    source::raw(media)
                }
                Err(e) => Err(e),
            }
        }
        "download" => {
            let mut net = Desktop::new(&q)?;
            let (m, v) = source::select(&q, &mut net)?;
            let output = Path::new(s("output"));
            ensure(output.is_absolute(), "保存位置无效。")?;
            let folder = output.parent().ok_or_else(Problem::malformed)?;
            let temporary = transfer::download(&mut net, &m, &v, folder)?;
            let ext = if !v.hls
                && v.audio.is_empty()
                && matches!(v.ext.as_str(), "mov" | "m4v" | "webm" | "mkv")
            {
                v.ext.as_str()
            } else {
                "mp4"
            };
            let file = folder.join(format!("media.{ext}"));
            fs::rename(&temporary, &file)?;
            Ok(json!({"files":[file],"verified":true}))
        }
        _ => Err(Problem::new("不支持此本地操作。").code("protocol")),
    }
}
