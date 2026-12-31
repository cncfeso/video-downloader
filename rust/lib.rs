//! Shared policy, resolvers and streaming engine. No browser or renderer handles are serialized.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{io, path::Path};

#[cfg(target_os = "android")]
mod android;
#[cfg(not(target_os = "android"))]
pub mod desktop;
pub mod hls;
pub mod links;
pub mod media;
pub mod resolve;
pub mod transfer;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MOBILE: &str = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
pub const WEB: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

pub type Result<T> = std::result::Result<T, Problem>;
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Problem {
    pub message: String,
    pub retry: bool,
    pub code: String,
}
impl Default for Problem {
    fn default() -> Self {
        Self::new("操作未完成，请重新尝试。")
    }
}
impl Problem {
    pub fn new(s: impl Into<String>) -> Self {
        Self {
            message: s.into(),
            retry: false,
            code: String::new(),
        }
    }
    pub fn network(s: impl Into<String>) -> Self {
        Self {
            retry: true,
            ..Self::new(s)
        }
    }
    pub fn code(mut self, name: &str) -> Self {
        self.code = name.into();
        self
    }
    pub fn malformed() -> Self {
        Self::new("视频来源返回了无法识别的数据，请重新解析。")
    }
    pub fn incomplete() -> Self {
        Self::network("视频数据不完整，已停止保存。请重新解析或更换清晰度。").code("incomplete")
    }
}
impl From<io::Error> for Problem {
    fn from(e: io::Error) -> Self {
        match e.kind() {
            io::ErrorKind::StorageFull => {
                Self::new("可用存储空间不足，请先清理空间。").code("ENOSPC")
            }
            io::ErrorKind::PermissionDenied => {
                Self::new("没有写入权限，请更换保存位置。").code("EACCES")
            }
            io::ErrorKind::UnexpectedEof => Self::incomplete(),
            _ => Self::new("读写视频文件失败，请检查磁盘空间和保存位置。").code("EIO"),
        }
    }
}
impl From<serde_json::Error> for Problem {
    fn from(_: serde_json::Error) -> Self {
        Self::malformed()
    }
}
impl From<url::ParseError> for Problem {
    fn from(_: url::ParseError) -> Self {
        Self::new("链接格式有误，请重新复制完整链接。")
    }
}
pub fn ensure(ok: bool, msg: &str) -> Result<()> {
    if !ok {
        return Err(Problem::new(msg));
    }
    Ok(())
}

#[derive(Default, Serialize, Deserialize, Debug, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct Media {
    pub site: String,
    pub title: String,
    pub author: String,
    pub cover: String,
    pub seconds: f64,
    pub agent: String,
    #[serde(rename = "ref")]
    pub referer: String,
    pub formats: Vec<Variant>,
    pub page: String,
    pub id: String,
}
#[derive(Default, Serialize, Deserialize, Debug, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct Variant {
    pub id: String,
    pub label: String,
    pub url: String,
    pub audio: String,
    pub alternate: String,
    pub audio_alternate: String,
    pub hls: bool,
    pub audio_hls: bool,
    pub width: u32,
    pub height: u32,
    pub bytes: u64,
    pub estimate: bool,
    pub exact_bytes: u64,
    pub validator: String,
    pub source: String,
    pub ext: String,
    pub codec: String,
}
impl Variant {
    pub fn new(url: String, w: u32, h: u32, bytes: u64) -> Self {
        let label = if w > 0 && h > 0 {
            format!("{}p  ·  {w} × {h}", w.min(h))
        } else {
            "原视频".into()
        };
        let hls = url
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .ends_with(".m3u8");
        Self {
            url,
            width: w,
            height: h,
            label,
            bytes,
            hls,
            ext: "mp4".into(),
            ..Self::default()
        }
    }
}
impl Media {
    pub fn new(site: &str, title: &str, page: &str) -> Self {
        let title = links::clean(title, 160);
        Self {
            site: site.into(),
            title: if title.is_empty() {
                format!("{site}视频")
            } else {
                title
            },
            page: page.into(),
            agent: MOBILE.into(),
            ..Self::default()
        }
    }
    pub fn add(&mut self, v: Variant) {
        if !v.url.is_empty()
            && !self.formats.iter().any(|x| {
                x.url == v.url
                    || (v.width > 0 && v.height > 0 && v.width == x.width && v.height == x.height)
            })
        {
            self.formats.push(v);
        }
    }
    pub fn finish(mut self) -> Result<Self> {
        ensure(
            !self.formats.is_empty(),
            "找不到可保存的视频，请确认作品可以正常观看。",
        )?;
        self.formats
            .sort_by_key(|v| std::cmp::Reverse(u64::from(v.width) * u64::from(v.height)));
        let mut ids = std::collections::HashSet::new();
        for v in &mut self.formats {
            if v.id.is_empty() {
                v.id = format!(
                    "{}-{}x{}",
                    if v.hls { "hls" } else { "video" },
                    v.width,
                    v.height
                );
            }
            let base = v.id.clone();
            let mut i = 1;
            while !ids.insert(v.id.clone()) {
                i += 1;
                v.id = format!("{base}-{i}");
            }
            if v.source.is_empty() {
                v.source = if v.url.contains("/playwm/") {
                    "watermarked"
                } else if self.site == links::DIRECT {
                    "original"
                } else {
                    "playback"
                }
                .into();
            }
        }
        Ok(self)
    }
}

#[derive(Default, Debug, Deserialize)]
#[serde(default)]
pub struct Head {
    pub url: String,
    pub mime: String,
    pub code: u16,
    pub length: i64,
    pub range: String,
    pub validator: String,
}
impl Head {
    pub fn total(&self) -> u64 {
        if self.code == 206 {
            self.range
                .split_once('/')
                .and_then(|p| p.1.parse().ok())
                .unwrap_or(0)
        } else {
            self.length.max(0) as u64
        }
    }
}
/// Hosts supply the platform HTTP stack and media APIs. Only one body is active per operation.
pub trait Host {
    fn call(&mut self, request: Value) -> Result<Value>;
    fn read(&mut self, buffer: &mut [u8]) -> Result<usize>;
    fn mobile(&self) -> bool {
        cfg!(target_os = "android")
    }
    fn checkpoint(&mut self) -> Result<()> {
        Ok(())
    }
    fn open(
        &mut self,
        url: &str,
        agent: &str,
        referer: &str,
        range: &str,
        page: bool,
    ) -> Result<Head> {
        let meta = self.call(
            json!({"op":"open","url":url,"agent":agent,"ref":referer,"range":range,"page":page}),
        )?;
        Ok(serde_json::from_value(meta)?)
    }
    fn close(&mut self) {
        let _ = self.call(json!({"op":"close"}));
    }
    fn text(
        &mut self,
        url: &str,
        agent: &str,
        referer: &str,
        page: bool,
    ) -> Result<(Head, String)> {
        let head = self.open(url, agent, referer, "", page)?;
        let limit = if page { 6 } else { 2 } * 1024 * 1024;
        let mut output = Vec::new();
        let mut buf = vec![0; 65536];
        let res = loop {
            match self.read(&mut buf) {
                Ok(0) => break Ok((head, String::from_utf8_lossy(&output).into_owned())),
                Ok(n) if n <= buf.len() && output.len() + n <= limit => {
                    output.extend_from_slice(&buf[..n])
                }
                Ok(_) => break Err(Problem::new("页面或播放列表过大，请换一条分享链接。")),
                Err(e) => break Err(e),
            }
        };
        self.close();
        res
    }
    fn report(&mut self, message: &str, done: u64, total: u64) -> Result<()> {
        self.call(json!({"op":"progress","message":message,"done":done,"total":total}))?;
        Ok(())
    }
    fn space(&mut self, dir: &Path, needed: u64) -> Result<()> {
        self.call(json!({"op":"space","dir":dir,"bytes":needed}))?;
        Ok(())
    }
}
