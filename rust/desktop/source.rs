//! Translate the in-memory browser extractor contract without handing any stream URL to the UI.
use super::http::{Desktop, field};
use crate::{Media, Problem, Result, Variant, WEB, ensure, links, resolve};
use serde_json::{Value, json};
use std::collections::HashSet;

pub fn raw(m: Media) -> Result<Value> {
    let mut formats = Vec::new();
    let mut audio = HashSet::new();
    for v in &m.formats {
        if !v.audio.is_empty() && audio.insert(&v.audio) {
            formats.push(json!({"format_id":format!("audio-{}",audio.len()),"url":v.audio,"ext":"m4a","vcodec":"none","acodec":"aac","protocol":if v.audio_hls{"m3u8_native"}else{"https"}}));
        }
        let mut fmt = json!({"format_id":v.id,"url":v.url,"ext":v.ext,"vcodec":v.codec,
            "acodec":if v.audio.is_empty(){"unknown"}else{"none"},
            "http_headers":{"User-Agent":m.agent,"Referer":m.referer},
            "protocol":if v.hls{"m3u8_native"}else{"https"},"native":v});
        if v.width > 0 {
            fmt["width"] = json!(v.width);
        }
        if v.height > 0 {
            fmt["height"] = json!(v.height);
        }
        if v.bytes > 0 {
            fmt[if v.estimate {
                "filesize_approx"
            } else {
                "filesize"
            }] = json!(v.bytes);
        }
        if v.source == "watermarked" {
            fmt["format_note"] = json!("watermarked");
        }
        formats.push(fmt);
    }
    let mut info = json!({"id":m.id,"title":m.title,"extractor":"rust","extractor_key":"Rust","webpage_url":m.page,
        "uploader":m.author,"formats":formats,"nativeAgent":m.agent,"nativeRef":m.referer});
    if !m.cover.is_empty() {
        info["thumbnail"] = json!(m.cover);
    }
    if m.seconds > 0. {
        info["duration"] = json!(m.seconds);
    }
    Ok(info)
}
fn address(v: &Value) -> Result<String> {
    let u = links::checked(field(v, "url"), false)?;
    if u.scheme() == "http"
        && links::host(
            u.host_str().unwrap_or_default(),
            &["xhscdn.com", "xhscdn.net"],
        )
    {
        return Ok(u.as_str().replacen("http://", "https://", 1));
    }
    Ok(u.into())
}
fn hls(v: &Value) -> bool {
    field(v, "protocol").contains("m3u8")
        || field(v, "url")
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .ends_with(".m3u8")
}
fn compatible(v: &Value) -> bool {
    v["has_drm"] != true
        && v["vcodec"] != "none"
        && v["ext"] != "mhtml"
        && links::checked(field(v, "url"), false).is_ok()
}

pub fn select(q: &Value, net: &mut Desktop) -> Result<(Media, Variant)> {
    let selector = field(q, "format");
    let wanted = selector
        .strip_prefix("bv*[format_id=\"")
        .and_then(|s| s.split_once("\"]"))
        .map(|x| x.0)
        .unwrap_or(selector);
    let unavailable = || Problem::new("原清晰度已失效，请重新解析并选择清晰度。").code("format");
    let info = &q["info"];
    if !info.is_object() {
        let m = resolve::resolve(net, field(q, "url"), false)?;
        let v = m
            .formats
            .iter()
            .find(|s| wanted.is_empty() || wanted == "best" || s.id == wanted)
            .ok_or_else(unavailable)?
            .clone();
        return Ok((m, v));
    }
    ensure(
        info["is_live"] != true && info["has_drm"] != true,
        "暂不支持直播或加密视频。",
    )?;
    let formats = info["formats"].as_array().map_or(&[][..], |f| f.as_slice());
    let f = formats
        .iter()
        .rev()
        .find(|v| compatible(v) && (wanted == "best" || field(v, "format_id") == wanted))
        .or_else(|| {
            if formats.is_empty() && compatible(info) {
                Some(info)
            } else {
                None
            }
        })
        .ok_or_else(unavailable)?;
    let mut m = Media::new(links::DIRECT, field(info, "title"), field(q, "url"));
    let header = |name: &str, native: &str, default: &str| {
        [
            field(info, native),
            field(&f["http_headers"], name),
            field(&q["headers"], name),
            default,
        ]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_default()
        .to_owned()
    };
    m.agent = header("User-Agent", "nativeAgent", WEB);
    m.referer = header("Referer", "nativeRef", "");
    if info["extractor"] == "rust" && f["native"].is_object() {
        let v: Variant = serde_json::from_value(f["native"].clone())?;
        ensure(v.url == field(f, "url"), "视频来源已变化，请重新解析。")?;
        return Ok((m, v));
    }
    let mut v = Variant::new(address(f)?, 0, 0, 0);
    v.hls = hls(f);
    v.ext = field(f, "ext").into();
    if f["acodec"] == "none" {
        let best = formats
            .iter()
            .filter(|a| {
                a["vcodec"] == "none"
                    && a["has_drm"] != true
                    && a["acodec"] != "none"
                    && address(a).is_ok()
            })
            .max_by_key(|a| {
                let aac = field(a, "acodec").starts_with("mp4a")
                    || a["acodec"] == "aac"
                    || a["ext"] == "m4a";
                (
                    aac,
                    a["abr"]
                        .as_f64()
                        .or_else(|| a["tbr"].as_f64())
                        .unwrap_or_default() as u64,
                )
            });
        if let Some(a) = best {
            v.audio = address(a)?;
            v.audio_hls = hls(a);
        }
    }
    Ok((m, v))
}
