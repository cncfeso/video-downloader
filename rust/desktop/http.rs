use super::{emit, tools};
use crate::{Host, Problem, Result, ensure, links};
use reqwest::{
    blocking::{Client, Response},
    header::{
        ACCEPT_ENCODING, CONTENT_RANGE, CONTENT_TYPE, COOKIE, ETAG, LAST_MODIFIED, LOCATION, RANGE,
        REFERER, USER_AGENT,
    },
    redirect::Policy,
};
use serde_json::{Value, json};
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use url::Url;

pub struct Desktop {
    client: Client,
    active: Option<Response>,
    cookies: Vec<Value>,
    pub ffmpeg: PathBuf,
    last_emit: Option<Instant>,
    stage: String,
}
fn header(response: &Response, key: reqwest::header::HeaderName) -> &str {
    response
        .headers()
        .get(key)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}
fn network(_: reqwest::Error) -> Problem {
    Problem::network("无法连接视频来源，请检查网络后重试。").code("network")
}
fn http(code: u16) -> Problem {
    let msg = match code {
        401 => "请先登录对应平台，再重新解析。".into(),
        403 | 412 => "平台拒绝了请求，请重新复制链接或登录后再试。".into(),
        404 | 410 => "链接或视频片段缺失，请重新解析或稍后重试。".into(),
        429 => "请求过于频繁，请稍后再试。".into(),
        _ => format!("视频来源暂时不可用（HTTP {code}）。"),
    };
    Problem {
        message: msg,
        retry: matches!(code, 404 | 408 | 416 | 429 | 500..=599),
        code: code.to_string(),
    }
}
pub fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or_default()
}
fn cookie_for(url: &Url, cookie: &Value) -> Option<String> {
    let h = url.host_str()?;
    let domain = field(cookie, "domain");
    if h != domain
        && !(domain.starts_with('.') && links::host(h, &[domain.trim_start_matches('.')]))
    {
        return None;
    }
    let path = field(cookie, "path");
    if !url.path().starts_with(path)
        || (!path.ends_with('/')
            && url.path() != path
            && !url.path()[path.len()..].starts_with('/'))
    {
        return None;
    }
    if cookie["secure"] == true && url.scheme() != "https" {
        return None;
    }
    let expires = cookie["expires"].as_f64().unwrap_or(-1.);
    if expires > 0. && expires < time::OffsetDateTime::now_utc().unix_timestamp() as f64 {
        return None;
    }
    let name = field(cookie, "name");
    let val = field(cookie, "value");
    if name.is_empty() || name.contains([';', '\r', '\n', '=']) || val.contains([';', '\r', '\n']) {
        return None;
    }
    Some(format!("{name}={val}"))
}
impl Desktop {
    pub fn new(q: &Value) -> Result<Self> {
        let timeout = q["timeout"].as_u64().unwrap_or(30).clamp(5, 300);
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(timeout))
            .redirect(Policy::none())
            .pool_max_idle_per_host(3)
            .build()
            .map_err(network)?;
        let ffmpeg = PathBuf::from(field(q, "ffmpeg"));
        Ok(Self {
            client,
            active: None,
            cookies: q["cookies"].as_array().cloned().unwrap_or_default(),
            ffmpeg,
            last_emit: None,
            stage: String::new(),
        })
    }
    fn get(&mut self, q: &Value) -> Result<Value> {
        let mut url = links::checked(field(q, "url"), false)?;
        let original = url.origin();
        let page = q["page"] == true;
        let short = page
            && links::host(
                url.host_str().unwrap_or(""),
                &[
                    "b23.tv",
                    "bili2233.cn",
                    "v.douyin.com",
                    "xhslink.com",
                    "xhslink.cn",
                ],
            );
        for _ in 0..10 {
            let mut req = self
                .client
                .get(url.clone())
                .header(USER_AGENT, field(q, "agent"))
                .header("Accept-Language", "zh-CN,zh;q=0.9");
            if !page {
                req = req.header(ACCEPT_ENCODING, "identity");
            }
            let range = field(q, "range");
            if !range.is_empty() {
                req = req.header(RANGE, range);
            }
            if url.origin() == original {
                let referer = field(q, "ref");
                if !referer.is_empty() && links::checked(referer, false).is_ok() {
                    req = req.header(REFERER, referer);
                }
                let cookies = self
                    .cookies
                    .iter()
                    .filter_map(|c| cookie_for(&url, c))
                    .collect::<Vec<_>>()
                    .join("; ");
                if !cookies.is_empty() {
                    req = req.header(COOKIE, cookies);
                }
            }
            let response = req.send().map_err(network)?;
            let code = response.status().as_u16();
            if matches!(code, 301 | 302 | 303 | 307 | 308) {
                let next = links::checked(url.join(header(&response, LOCATION))?.as_str(), false)?;
                ensure(
                    url.scheme() != "https" || next.scheme() == "https",
                    "视频来源要求不安全的跳转，已停止连接。",
                )?;
                if short
                    && links::site(&next) != links::DIRECT
                    && !links::host(
                        next.host_str().unwrap_or(""),
                        &[
                            "b23.tv",
                            "bili2233.cn",
                            "v.douyin.com",
                            "xhslink.com",
                            "xhslink.cn",
                        ],
                    )
                {
                    return Ok(json!({"url":next.as_str(),"code":code}));
                }
                url = next;
                continue;
            }
            if code != 200 && code != 206 {
                return Err(http(code));
            }
            let mut validator = header(&response, ETAG);
            if validator.is_empty() || validator.starts_with("W/") {
                validator = header(&response, LAST_MODIFIED);
            }
            let h = json!({"url":url.as_str(),"code":code,"mime":header(&response,CONTENT_TYPE).to_ascii_lowercase(),
                "length":response.content_length().and_then(|n|i64::try_from(n).ok()).unwrap_or(-1),
                "range":header(&response,CONTENT_RANGE),"validator":validator});
            self.active = Some(response);
            return Ok(h);
        }
        Err(Problem::new("链接跳转过多，请重新复制作品链接。"))
    }
}
impl Host for Desktop {
    fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
        self.active
            .as_mut()
            .ok_or_else(Problem::malformed)?
            .read(buf)
            .map_err(|_| Problem::network("传输意外中断，请检查网络后重试。").code("network"))
    }
    fn close(&mut self) {
        self.active = None;
    }
    fn call(&mut self, request: Value) -> Result<Value> {
        let path = |k: &str| Path::new(field(&request, k));
        match field(&request, "op") {
            "open" => return self.get(&request),
            "close" => self.close(),
            "space" => {} // OS write errors are mapped to ENOSPC and never published.
            "combine" => tools::combine(
                &self.ffmpeg,
                path("video"),
                request["audio"].as_str().map(Path::new),
                path("output"),
            )?,
            "verify" => tools::verify(
                &self.ffmpeg,
                path("file"),
                request["audio"] == true,
                request["seconds"].as_f64().unwrap_or(0.),
                request["rounded"].as_u64().unwrap_or(0),
            )?,
            "progress" => {
                let label = field(&request, "message");
                let done = request["done"].as_u64().unwrap_or(0);
                let total = request["total"].as_u64().unwrap_or(0);
                let mut p = if total > 0 {
                    done as f64 / total as f64
                } else {
                    0.
                };
                if label == "正在下载画面" {
                    p *= 0.85;
                }
                if label == "正在下载声音" {
                    p = 0.85 + 0.15 * p;
                }
                if label.contains("合并") || label.contains("检查") {
                    p = 1.;
                }
                if self
                    .last_emit
                    .is_none_or(|t| t.elapsed().as_millis() >= 210)
                    || (!label.starts_with("正在下载片段") && label != self.stage)
                {
                    emit(
                        json!({"kind":"progress","status":"downloading","progress":p.clamp(0.,1.)*0.985,"downloaded":done,"total":total,"message":label}),
                    )?;
                    self.last_emit = Some(Instant::now());
                    self.stage = label.to_owned();
                }
            }
            _ => return Err(Problem::malformed()),
        }
        Ok(Value::Null)
    }
}
