//! Resolve one explicitly submitted work using only streams returned to this viewer.
use crate::{
    Host, MOBILE, Media, Problem, Result, Variant, WEB, ensure, hls,
    links::{self, clean, host, secure, site},
};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::{Value as V, json};
use std::{
    collections::{BTreeMap, HashSet},
    sync::LazyLock,
};
use url::Url;

fn strv(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
fn num(v: &V) -> u64 {
    v.as_u64().or_else(|| strv(v).parse().ok()).unwrap_or(0)
}
fn dim(v: &V) -> u32 {
    num(v).try_into().unwrap_or(0)
}
fn yes(v: &V) -> bool {
    v.as_bool().unwrap_or(false) || num(v) != 0 || strv(v) == "true"
}
fn pick<'a>(v: &'a V, keys: &[&str]) -> &'a str {
    keys.iter()
        .map(|k| strv(&v[k]))
        .find(|s| !s.is_empty())
        .unwrap_or("")
}
fn arr(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn query(url: &Url, key: &str) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}
fn capture<'a>(text: &'a str, pattern: &Regex) -> &'a str {
    pattern
        .captures(text)
        .and_then(|m| m.get(1))
        .map(|m| m.as_str())
        .unwrap_or_default()
}
fn first(list: &V, domains: &[&str]) -> String {
    arr(list)
        .iter()
        .map(|v| secure(strv(v), domains))
        .find(|s| !s.is_empty())
        .unwrap_or_default()
}
fn api(host: &mut dyn Host, endpoint: &str, referer: &str) -> Result<V> {
    let (_, text) = host.text(
        &format!("https://api.bilibili.com/x/{endpoint}"),
        WEB,
        referer,
        true,
    )?;
    let mut response: V = serde_json::from_str(&text)?;
    let data = response["data"].take();
    let code = response["code"].as_i64().unwrap_or(-1);
    if matches!(code, -404 | 62002) {
        return Err(Problem::new("视频已失效或不可见。").code("unavailable"));
    }
    if code != 0
        || !data.is_object()
        || !strv(&data["v_voucher"]).is_empty()
        || yes(&data["is_preview"])
    {
        return Err(
            Problem::new("哔哩哔哩未提供完整播放地址，请确认观看权限或先登录。").code("login"),
        );
    }
    Ok(data)
}
fn endpoints(v: &V) -> Vec<String> {
    let mut endpoints = std::iter::once(pick(v, &["baseUrl", "base_url", "url"]))
        .chain(
            arr(&v["backupUrl"])
                .iter()
                .chain(arr(&v["backup_url"]))
                .map(strv),
        )
        .map(|s| secure(s, &[]))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    endpoints.sort_by_key(|s| Url::parse(s).ok().and_then(|u| u.port()).is_some());
    endpoints.dedup();
    endpoints
}
fn codec(v: &V) -> u8 {
    let name = strv(&v["codecs"]);
    if name.starts_with("avc") {
        3
    } else if name.starts_with("hev") || name.starts_with("hvc") {
        2
    } else if name.starts_with("av01") {
        1
    } else {
        0
    }
}
fn bili(net: &mut dyn Host, u: &Url) -> Result<Media> {
    static ID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^/(?:s/)?video/(BV[0-9a-z]{10}|av[0-9]{1,18})(?:/|$)").unwrap()
    });
    let id = capture(u.path(), &ID);
    ensure(!id.is_empty(), "请复制哔哩哔哩单个视频的链接。")?;
    let arg = if id[..2].eq_ignore_ascii_case("BV") {
        format!("bvid=BV{}", &id[2..])
    } else {
        format!("aid={}", &id[2..])
    };
    let index = query(u, "p")
        .unwrap_or_else(|| "1".into())
        .parse::<usize>()
        .unwrap_or(0);
    ensure(
        (1..=99999).contains(&index),
        "分 P 参数无效，请从对应分集重新分享。",
    )?;
    let page = format!("https://www.bilibili.com/video/{id}?p={index}");
    let view = api(net, &format!("web-interface/view?{arg}"), &page)?;
    let rights = &view["rights"];
    if ["pay", "ugc_pay", "is_stein_gate"]
        .iter()
        .any(|&k| yes(&rights[k]))
        || (!rights["download"].is_null() && !yes(&rights["download"]))
        || yes(&view["is_upower_exclusive"])
        || !strv(&view["redirect_url"]).is_empty()
    {
        return Err(
            Problem::new("此作品未开放普通视频下载，或属于付费、互动内容。").code("restricted"),
        );
    }
    let pages = arr(&view["pages"]);
    let part = pages
        .get(index - 1)
        .filter(|x| num(&x["cid"]) > 0)
        .ok_or_else(|| Problem::new("找不到指定分 P，请检查分享链接。"))?;
    let mut title = strv(&view["title"]).to_owned();
    if pages.len() > 1 {
        title += &format!(" · P{index} {}", strv(&part["part"]));
    }
    let mut m = Media::new(links::BILI, &title, &page);
    m.id = format!("{id}-{index}");
    m.agent = WEB.into();
    m.referer = page.clone();
    m.author = clean(strv(&view["owner"]["name"]), 48);
    m.seconds = num(&part["duration"]) as f64;
    if m.seconds == 0.0 {
        m.seconds = num(&view["duration"]) as f64;
    }
    m.cover = secure(strv(&part["first_frame"]), &[]);
    if m.cover.is_empty() {
        m.cover = secure(strv(&view["pic"]), &[]);
    }
    let path = format!("player/playurl?{arg}&cid={}", num(&part["cid"]));
    let mut data = api(net, &format!("{path}&fnval=4048&qn=80&fourk=1"), &page)?;
    let dash = &data["dash"];
    if let Some(audio) = arr(&dash["audio"])
        .iter()
        .filter(|x| {
            x.get("drm").is_none()
                && strv(&x["codecs"]).starts_with("mp4a")
                && !endpoints(x).is_empty()
        })
        .max_by_key(|x| num(&x["bandwidth"]))
    {
        let addresses = endpoints(audio);
        let mut tiers = BTreeMap::new();
        for v in arr(&dash["video"]) {
            if v.get("drm").is_some() || codec(v) == 0 || endpoints(v).is_empty() {
                continue;
            }
            let current = tiers.entry(num(&v["id"])).or_insert(v);
            if codec(v) > codec(current) {
                *current = v;
            }
        }
        for (id, v) in tiers {
            let urls = endpoints(v);
            let mut variant = Variant::new(urls[0].clone(), dim(&v["width"]), dim(&v["height"]), 0);
            variant.id = format!("bili-{id}");
            variant.codec = strv(&v["codecs"]).into();
            variant.audio = addresses[0].clone();
            variant.alternate = urls.get(1).cloned().unwrap_or_default();
            variant.audio_alternate = addresses.get(1).cloned().unwrap_or_default();
            variant.estimate = num(&v["size"]) == 0 || num(&audio["size"]) == 0;
            variant.bytes = if variant.estimate {
                (m.seconds * (num(&v["bandwidth"]) as f64 + num(&audio["bandwidth"]) as f64) / 8.0)
                    as u64
            } else {
                num(&v["size"]).saturating_add(num(&audio["size"]))
            };
            m.formats.push(variant);
        }
    }
    if m.formats.is_empty() {
        if !data["durl"].is_array() {
            data = api(
                net,
                &format!("{path}&fnval=1&qn=64&platform=html5&high_quality=1"),
                &page,
            )?;
        }
        if let [file] = arr(&data["durl"])
            && !strv(&data["format"]).contains("flv")
            && let Some(url) = endpoints(file).first()
        {
            let mut v = Variant::new(url.clone(), 0, 0, num(&file["size"]));
            v.label = "原视频  ·  MP4".into();
            m.formats.push(v);
        }
    }
    m.finish()
}

// Read JSON, never evaluate embedded script. Normalize JavaScript undefined only outside strings.
fn assignment(html: &str, key: &str) -> V {
    let Ok(re) = Regex::new(&format!(r"(?:window\.)?{}\s*=\s*\{{", regex::escape(key))) else {
        return V::Null;
    };
    let Some(found) = re.find(html) else {
        return V::Null;
    };
    let text = &html[found.end() - 1..];
    let mut data = Vec::with_capacity(text.len().min(64 * 1024));
    let (mut quoted, mut escaped, mut depth, mut i) = (false, false, 0usize, 0);
    let bytes = text.as_bytes();
    while i < bytes.len() {
        let ch = bytes[i];
        if quoted {
            if escaped {
                escaped = false;
            } else if ch == b'\\' {
                escaped = true;
            } else if ch == b'"' {
                quoted = false;
            }
        } else {
            match ch {
                b'"' => quoted = true,
                b'{' => depth += 1,
                b'}' => depth = depth.saturating_sub(1),
                b'u' if bytes[i..].starts_with(b"undefined") => {
                    data.extend_from_slice(b"null");
                    i += 9;
                    continue;
                }
                _ => {}
            }
        }
        data.push(ch);
        i += 1;
        if depth == 0 {
            break;
        }
    }
    serde_json::from_slice(&data).unwrap_or_default()
}
fn meta(html: &str, name: &str) -> String {
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<meta\s[^>]+>").unwrap());
    static KEY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)(?:name|property)\s*=\s*['"]([^'"]+)['"]"#).unwrap());
    static VALUE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)content\s*=\s*['"]([^'"]+)['"]"#).unwrap());
    TAG.find_iter(html)
        .map(|tag| tag.as_str())
        .find(|s| s.len() < 16384 && capture(s, &KEY).eq_ignore_ascii_case(name))
        .map(|s| {
            capture(s, &VALUE)
                .replace("&amp;", "&")
                .replace("&#39;", "'")
                .replace("&quot;", "\"")
                .trim()
                .to_owned()
        })
        .unwrap_or_default()
}
fn douyin(net: &mut dyn Host, u: &Url) -> Result<Media> {
    static ID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"/(?:video|note|slides)/([0-9]{8,24})(?:/|$)").unwrap());
    let mut id = capture(u.path(), &ID).to_string();
    if id.is_empty() {
        id = query(u, "modal_id").unwrap_or_default();
    }
    ensure(
        (8..=24).contains(&id.len()) && id.bytes().all(|n| n.is_ascii_digit()),
        "请打开一条抖音视频，复制作品分享链接。",
    )?;
    let referer = format!("https://www.iesdouyin.com/share/video/{id}/");
    let (_, html) = net.text(&referer, MOBILE, "https://www.iesdouyin.com/", true)?;
    let data = assignment(&html, "_ROUTER_DATA");
    let item = data["loaderData"]
        .as_object()
        .into_iter()
        .flat_map(|o| o.values())
        .flat_map(|it| arr(&it["videoInfoRes"]["item_list"]))
        .find(|v| strv(&v["aweme_id"]) == id || num(&v["aweme_id"]).to_string() == id)
        .ok_or_else(|| {
            Problem::new("抖音未返回作品，请检查链接或在平台页面完成验证后重试。").code("login")
        })?;
    ensure(
        arr(&item["images"]).is_empty(),
        "这是一条图文作品，请换一条视频链接。",
    )?;
    let allow = &item["video_control"]["allow_download"];
    if !allow.is_null() && !yes(allow) {
        return Err(Problem::new("该作品未开放下载。").code("restricted"));
    }
    let video = &item["video"];
    let mut m = Media::new(links::DY, strv(&item["desc"]), u.as_str());
    m.id = id;
    m.referer = referer;
    m.author = clean(strv(&item["author"]["nickname"]), 48);
    m.seconds = num(&video["duration"]) as f64 / 1000.;
    m.cover = first(&video["cover"]["url_list"], &[]);
    for (addr, w, h) in arr(&video["bit_rate"])
        .iter()
        .map(|r| (&r["play_addr"], 0, 0))
        .chain(std::iter::once((
            &video["play_addr"],
            dim(&video["width"]),
            dim(&video["height"]),
        )))
    {
        if yes(&addr["is_hls"]) || yes(&addr["is_drm"]) {
            continue;
        }
        let url = first(
            &addr["url_list"],
            &[
                "douyinvod.com",
                "douyin.com",
                "snssdk.com",
                "bytecdn.cn",
                "bytedance.com",
                "iesdouyin.com",
                "zjcdn.com",
                "douyincdn.com",
                "douyincdn.cn",
                "bytevcloud.com",
            ],
        );
        let mut v = Variant::new(
            url,
            if addr["width"].is_null() {
                w
            } else {
                dim(&addr["width"])
            },
            if addr["height"].is_null() {
                h
            } else {
                dim(&addr["height"])
            },
            num(&addr["data_size"]),
        );
        v.codec = "h264".into();
        m.add(v);
    }
    m.finish()
}
fn xhs(net: &mut dyn Host, u: &Url) -> Result<Media> {
    static ID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)/(?:explore|discovery/item|user/profile/[^/]+|item)/([0-9a-f]{16,32})(?:/|$)",
        )
        .unwrap()
    });
    let id = capture(u.path(), &ID);
    ensure(!id.is_empty(), "请复制一篇小红书视频笔记的完整分享链接。")?;
    let (head, html) = net.text(u.as_str(), WEB, "https://www.xiaohongshu.com/", true)?;
    let dest = Url::parse(&head.url)?;
    ensure(
        host(dest.host_str().unwrap_or_default(), &["xiaohongshu.com"]),
        "未能打开小红书笔记。",
    )?;
    ensure(
        !dest.path().starts_with("/404"),
        "小红书显示笔记不可用。请从原笔记重新分享，保留完整链接。",
    )?;
    if dest.path().starts_with("/login") || dest.path().starts_with("/auth") {
        return Err(Problem::new("小红书要求先登录，请登录后重新解析。").code("login"));
    }
    let data = assignment(&html, "__INITIAL_STATE__");
    let note = &data["note"]["noteDetailMap"][id]["note"];
    ensure(note["type"] != "normal", "这是图文笔记，请换一篇视频笔记。")?;
    let title = pick(note, &["title", "desc"]);
    let mut m = Media::new(links::XHS, title, u.as_str());
    m.id = id.into();
    if title.is_empty() {
        let og = meta(&html, "og:title");
        if !og.is_empty() {
            m.title = clean(&og, 160);
        }
    }
    m.referer = "https://www.xiaohongshu.com/".into();
    m.agent = WEB.into();
    m.cover = secure(&meta(&html, "og:image"), &[]);
    m.author = clean(strv(&note["user"]["nickname"]), 48);
    let domains = &["xhscdn.com", "xiaohongshu.com", "xhslink.com", "xhscdn.net"];
    let mut protected = false;
    for codec in ["h264", "h265", "av1"] {
        for v in arr(&note["video"]["media"]["stream"][codec]) {
            if yes(&v["isDrm"]) || yes(&v["is_drm"]) {
                protected = true;
                continue;
            }
            let mut url = secure(pick(v, &["masterUrl", "master_url"]), domains);
            let backup = first(
                if v["backupUrls"].is_null() {
                    &v["backup_urls"]
                } else {
                    &v["backupUrls"]
                },
                domains,
            );
            if url.is_empty() {
                url = backup.clone();
            }
            let mut tier = Variant::new(url, dim(&v["width"]), dim(&v["height"]), num(&v["size"]));
            tier.codec = codec.into();
            tier.alternate = backup;
            m.add(tier);
            m.seconds = m.seconds.max(num(&v["duration"]) as f64 / 1000.);
        }
    }
    if m.formats.is_empty() && protected {
        return Err(Problem::new("加密视频无法下载。").code("encrypted"));
    }
    if m.formats.is_empty() {
        for tag in ["og:video:secure_url", "og:video", "og:video:url"] {
            let url = secure(&meta(&html, tag), domains);
            if !url.is_empty() {
                m.add(Variant::new(url, 0, 0, 0));
                break;
            }
        }
    }
    if m.formats.is_empty() {
        return Err(Problem::new(
            "未找到可用视频。请保留分享链接里的参数，确认是视频笔记，必要时登录小红书。",
        )
        .code("login"));
    }
    m.finish()
}

fn probe(net: &mut dyn Host, raw: &str, m: &Media) -> Result<(crate::Head, Vec<u8>)> {
    let head = net.open(raw, &m.agent, &m.referer, "bytes=0-2047", false)?;
    let mut buf = vec![0; 16];
    let mut n = 0;
    while n < buf.len() {
        match net.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(got) => n += got,
            Err(e) => {
                net.close();
                return Err(e);
            }
        }
    }
    buf.truncate(n);
    net.close();
    Ok((head, buf))
}
fn channels(net: &mut dyn Host, u: &Url, allowed: bool) -> Result<Media> {
    ensure(allowed, "需要先同意使用腾讯元宝解析。")?;
    let share = links::share(u)?;
    let api = "https://yuanbao.tencent.com/api/weixin/get_parse_result";
    let res=net.call(json!({"op":"post","url":api,"ref":"https://yuanbao.tencent.com/chat","auth":true,"body":{"type":"video_channel_url","url":share,"scene":1}}))?;
    let preview = strv(&res["data"]["playable_url"]);
    if preview.is_empty() {
        return Err(Problem::new("腾讯元宝未返回播放页，请完成登录并确认链接有效。").code("login"));
    }
    let feed = links::checked(preview, true)?;
    ensure(
        feed.host_str() == Some("channels.weixin.qq.com")
            && feed.path() == "/finder-preview/pages/feed"
            && feed.port().is_none(),
        "平台返回了无法确认的播放页。",
    )?;
    let token = query(&feed, "token").unwrap_or_default();
    let eid = query(&feed, "eid").unwrap_or_default();
    ensure(
        !token.is_empty() && !eid.is_empty(),
        "视频号的播放链接已失效。",
    )?;
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let url = format!(
        "https://channels.weixin.qq.com/finder-preview/api/feed/get_feed_info?_rid={:x}-{:08x}&_pageUrl=https%3A%2F%2Fchannels.weixin.qq.com%2Ffinder-preview%2Fpages%2Ffeed",
        t.as_secs(),
        t.subsec_nanos()
    );
    let r=net.call(json!({"op":"post","url":url,"ref":preview,"auth":false,"body":{"baseReq":{"generalToken":token},"exportId":eid}}))?;
    let item = &r["data"]["feedInfo"];
    ensure(
        num(&r["errCode"]) == 0 && item.is_object(),
        "视频号未返回可用作品，请检查登录和访问权限。",
    )?;
    let domains = &["qq.com", "qpic.cn", "qlogo.cn", "gtimg.com"];
    let mut m = Media::new(links::WX, strv(&item["description"]), &share);
    m.agent = WEB.into();
    m.referer = preview.into();
    m.cover = secure(strv(&item["coverUrl"]), domains);
    m.author = clean(strv(&r["data"]["authorInfo"]["nickname"]), 48);
    let mut used = HashSet::new();
    for (info, codec) in [
        (&item["h264VideoInfo"], "H.264"),
        (&item["h265VideoInfo"], "H.265"),
        (item, ""),
    ] {
        let raw = secure(strv(&info["videoUrl"]), domains);
        if raw.is_empty() || !used.insert(raw.clone()) {
            continue;
        }
        if let Ok((head, bytes)) = probe(net, &raw, &m)
            && bytes.get(4..8) == Some(b"ftyp")
        {
            let mut v = Variant::new(
                raw,
                dim(&info["width"]),
                dim(&info["height"]),
                if head.total() > 0 {
                    head.total()
                } else {
                    num(&info["fileSize"])
                },
            );
            v.codec = codec.replace('.', "").to_ascii_lowercase();
            if !codec.is_empty() {
                v.label = format!("{codec}  ·  {}", v.label);
            }
            m.formats.push(v);
        }
        net.checkpoint()?;
    }
    ensure(
        !m.formats.is_empty(),
        "视频号没有提供可直接保存的 MP4。暂不支持加密或受限视频。",
    )?;
    m.finish()
}
pub fn direct(
    net: &mut dyn Host,
    u: &Url,
    reference: &str,
    agent: &str,
    manifest: bool,
) -> Result<Media> {
    let name =
        percent_decode_str(u.path().rsplit('/').next().unwrap_or_default()).decode_utf8_lossy();
    let ext = name
        .rsplit_once('.')
        .map(|s| s.1.to_ascii_lowercase())
        .unwrap_or_default();
    let title = if matches!(
        ext.as_str(),
        "mp4" | "m4v" | "mov" | "m3u8" | "mkv" | "webm"
    ) {
        name.rsplit_once('.').unwrap().0
    } else {
        &name
    };
    let mut m = Media::new(
        links::DIRECT,
        if title.is_empty() {
            "网络视频"
        } else {
            title
        },
        u.as_str(),
    );
    if !agent.is_empty() {
        m.agent = agent.to_owned();
    }
    m.referer = reference.into();
    m.author = u.host_str().unwrap_or_default().into();
    if manifest || ext == "m3u8" {
        hls::variants(net, &mut m, u.as_str())?;
    } else {
        let (head, buf) = probe(net, u.as_str(), &m)?;
        if head.mime.contains("mpegurl") || buf.starts_with(b"#EXTM3U") {
            hls::variants(net, &mut m, u.as_str())?;
        } else {
            let mp4 = buf.get(4..8) == Some(b"ftyp") && buf.len() >= 12;
            let webm = !net.mobile() && buf.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]);
            if !mp4 && !webm
                || head.mime.starts_with("audio/")
                || matches!(ext.as_str(), "m4a" | "aac" | "mp3")
                || buf.get(8..12) == Some(b"M4A ")
            {
                return Err(Problem::new(
                    "该地址没有返回可用的视频，请使用支持的平台分享链接或视频直链。",
                )
                .code("not-video"));
            }
            let mut v = Variant::new(u.to_string(), 0, 0, head.total());
            if webm {
                v.ext = if ext == "mkv" { "mkv" } else { "webm" }.into();
            } else if matches!(ext.as_str(), "mov" | "m4v") {
                v.ext = ext;
            }
            v.id = if net.mobile() { "direct" } else { "http" }.into();
            if net.mobile() {
                v.label = "原视频  ·  MP4".into();
            }
            v.exact_bytes = v.bytes;
            v.validator = head.validator;
            m.formats.push(v);
        }
    }
    m.finish()
}
pub fn resolve(net: &mut dyn Host, input: &str, tencent: bool) -> Result<Media> {
    let raw = links::normalize(input, net.mobile())?;
    let mut u = links::checked(&raw, net.mobile())?;
    let platform = site(&u);
    if host(
        u.host_str().unwrap_or_default(),
        &[
            "b23.tv",
            "bili2233.cn",
            "v.douyin.com",
            "xhslink.com",
            "xhslink.cn",
        ],
    ) {
        let reply = net.open(&raw, MOBILE, "", "", true)?;
        net.close();
        u = links::checked(&reply.url, net.mobile())?;
        ensure(site(&u) == platform, "分享链接没有跳转到对应平台。")?;
    }
    let mobile = net.mobile();
    match platform {
        links::WX => channels(net, &u, tencent),
        links::BILI => bili(net, &u),
        links::DY => douyin(net, &u),
        links::XHS => xhs(net, &u),
        _ => direct(net, &u, "", if mobile { MOBILE } else { WEB }, false),
    }
}
