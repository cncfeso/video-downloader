use crate::{Problem, Result, ensure};
use regex::Regex;
use std::sync::LazyLock;
use url::Url;

pub const DY: &str = "抖音";
pub const XHS: &str = "小红书";
pub const BILI: &str = "哔哩哔哩";
pub const WX: &str = "微信视频号";
pub const DIRECT: &str = "视频直链";

pub fn host(h: &str, roots: &[&str]) -> bool {
    roots
        .iter()
        .any(|root| h == *root || h.strip_suffix(root).is_some_and(|s| s.ends_with('.')))
}
pub fn site(u: &Url) -> &'static str {
    let h = u.host_str().unwrap_or_default();
    if host(h, &["douyin.com", "iesdouyin.com"]) {
        DY
    } else if host(h, &["b23.tv", "bilibili.com", "bili2233.cn"]) {
        BILI
    } else if host(h, &["xiaohongshu.com", "xhslink.com", "xhslink.cn"]) {
        XHS
    } else if matches!(h, "weixin.qq.com" | "channels.weixin.qq.com") {
        WX
    } else {
        DIRECT
    }
}
pub fn clean(s: &str, max: usize) -> String {
    s.chars()
        .map(|c| {
            if c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}') {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max)
        .collect()
}
pub fn filename(s: &str, max: usize) -> String {
    let name = clean(s, max).replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_");
    // Leave room for a suffix and extension on filesystems with 255-byte components.
    let limit = name.floor_char_boundary(226);
    let name = name[..limit].trim_matches([' ', '.']);
    if name.is_empty() {
        return "视频".into();
    }
    static DEVICE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)").unwrap());
    if DEVICE.is_match(name) {
        format!("_{name}")
    } else {
        name.to_string()
    }
}
pub fn checked(s: &str, mobile: bool) -> Result<Url> {
    let err = "请使用有效的 HTTPS 视频链接。";
    ensure(
        s.len() <= 32768 && !s.contains(['\n', '\r', '\\', '\0']),
        err,
    )?;
    let url = Url::parse(s)?;
    let h = url.host_str().unwrap_or_default();
    ensure(
        !h.is_empty()
            && url.username().is_empty()
            && url.password().is_none()
            && matches!(url.scheme(), "http" | "https"),
        err,
    )?;
    if mobile {
        let port = url.port().is_none()
            || matches!(url.port(), Some(4483 | 8082))
                && host(h, &["bilivideo.cn", "mountaintoys.cn"]);
        ensure(
            url.scheme() == "https"
                && port
                && url.domain().is_some()
                && h.contains('.')
                && !h.ends_with('.')
                && !host(h, &["local", "localhost", "internal", "lan"]),
            err,
        )?;
    }
    Ok(url)
}
pub fn secure(raw: &str, domains: &[&str]) -> String {
    let s = if raw.starts_with("//") {
        format!("https:{raw}")
    } else {
        raw.replacen("http://", "https://", 1)
    };
    let Ok(u) = checked(&s, true) else {
        return String::new();
    };
    if domains.is_empty() || host(u.host_str().unwrap_or_default(), domains) {
        u.into()
    } else {
        String::new()
    }
}
pub fn share(u: &Url) -> Result<String> {
    static PATH: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^/sph/[a-zA-Z0-9_-]{1,128}/?$").unwrap());
    ensure(
        u.host_str() == Some("weixin.qq.com") && PATH.is_match(u.path()),
        "请复制带 weixin.qq.com/sph/ 的视频号分享链接。",
    )?;
    Ok(format!(
        "https://weixin.qq.com{}",
        u.path().trim_end_matches('/')
    ))
}
pub fn normalize(text: &str, mobile: bool) -> Result<String> {
    static LINK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)https?://[^\s<>"「」【】《》“”‘’，。！？；（）、]+"#).unwrap()
    });
    static SEP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)[,;]+(https?://)").unwrap());
    static HAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{Han}").unwrap());
    ensure(
        text.encode_utf16().count() <= if mobile { 16384 } else { 8192 },
        "文案过长，请只复制一个视频地址。",
    )?;
    let value = SEP.replace_all(text, " $1");
    let mut first = None;
    for found in LINK.find_iter(&value) {
        let mut raw = found
            .as_str()
            .trim_end_matches(['.', ',', '!', ';', ':', ')', ']'])
            .to_owned();
        ensure(
            raw.encode_utf16().count() <= 8192,
            "链接过长，请重新复制分享链接。",
        )?;
        if mobile {
            raw = format!("https://{}", raw.split_once("://").unwrap().1);
        }
        let mut url = checked(&raw, mobile)?;
        let platform = site(&url);
        if platform != DIRECT
            && url.query().is_none()
            && let Some(h) = HAN.find(&raw)
        {
            url = checked(&raw[..h.start()], mobile)?;
        }
        if !mobile {
            let h = url.host_str().unwrap_or_default();
            if platform == DY
                && matches!(url.path().trim_end_matches('/'), "/series" | "/jingxuan")
                && let Some((_, id)) = url.query_pairs().find(|(k, v)| {
                    k == "modal_id" && !v.is_empty() && v.bytes().all(|x| x.is_ascii_digit())
                })
            {
                url = Url::parse(&format!("https://www.douyin.com/video/{id}"))?;
            } else if platform != DIRECT
                || host(
                    h,
                    &[
                        "instagram.com",
                        "x.com",
                        "twitter.com",
                        "youtube.com",
                        "youtu.be",
                        "tiktok.com",
                        "weibo.com",
                    ],
                )
            {
                let is_x = host(h, &["twitter.com", "x.com"]);
                let query = url
                    .query()
                    .unwrap_or("")
                    .split('&')
                    .filter(|pair| {
                        let name = pair.split('=').next().unwrap_or("");
                        !(name.starts_with("utm_")
                            || matches!(
                                name,
                                "stkn"
                                    | "igsh"
                                    | "share_token"
                                    | "share_source"
                                    | "from_tab_name"
                                    | "spm_id_from"
                                    | "vd_source"
                            )
                            || is_x && matches!(name, "s" | "t"))
                    })
                    .collect::<Vec<_>>()
                    .join("&");
                url.set_query((!query.is_empty()).then_some(query.as_str()));
            }
        }
        if let Some(prev) = &first {
            ensure(
                prev == url.as_str(),
                "一次只能解析一条链接，请保留一个视频地址。",
            )?;
        }
        first = Some(url.to_string());
    }
    first.ok_or_else(|| Problem::new("没找到链接。请从视频的分享菜单复制完整链接。"))
}
