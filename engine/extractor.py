"""Metadata-only adapter for third-party yt-dlp extractors. No transfers or persistence."""
import json
from http.cookiejar import Cookie
import sys

for stream in (sys.stdin, sys.stdout, sys.stderr):
    stream.reconfigure(encoding="utf-8")


def emit(**message):
    print(json.dumps(message, ensure_ascii=False), flush=True)


class Quiet:
    def debug(self, *_args, **_kwargs):
        pass

    info = warning = error = debug


def run():
    from yt_dlp import YoutubeDL
    from yt_dlp.version import __version__
    from yt_dlp.networking._helper import make_ssl_context

    req = json.load(sys.stdin)
    if req.get("operation") == "version":
        make_ssl_context()
        return {"version": __version__}
    if req.get("operation") != "extract":
        raise ValueError()
    options = {
        "logger": Quiet(), "quiet": True, "cachedir": False, "socket_timeout": 20,
        "skip_download": True, "noplaylist": True, "playlistend": 2,
        "http_headers": req.get("headers") or {}, "ffmpeg_location": req.get("ffmpeg"),
        "extractor_args": {"youtube": {"lang": ["zh-CN" if req.get("locale") == "zh" else "en"]}},
        "js_runtimes": {"node": {"path": req["node"]}} if req.get("node") else {},
    }
    with YoutubeDL(options) as ydl:
        for c in req.get("cookies") or []:
            domain = c["domain"]
            ydl.cookiejar.set_cookie(Cookie(
                0, c["name"], c["value"], None, False, domain, domain.startswith("."),
                domain.startswith("."), c.get("path", "/"), True, c.get("secure", False),
                int(c["expires"]) if c.get("expires", -1) > 0 else None,
                False, None, None, {}, False))
        info = ydl.extract_info(req["url"], download=False)
        if info.get("is_live") or info.get("has_drm"):
            raise ValueError()
        return ydl.sanitize_info(info)


if __name__ == "__main__":
    try:
        emit(kind="result", result=run())
    except Exception:
        # Exceptions from providers can contain bearer links and HTTP headers.
        emit(kind="error", code="extract", message="平台没有返回可用视频，请检查链接或登录后重试。")
        sys.exit(1)
