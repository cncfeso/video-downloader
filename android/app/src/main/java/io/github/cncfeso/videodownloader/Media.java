package io.github.cncfeso.videodownloader;

import android.graphics.Bitmap;
import java.io.IOException;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** UI metadata and temporary stream addresses. Never serialize these objects. */
final class Media {
    static final String BILI = "哔哩哔哩", DY = "抖音", XHS = "小红书", WX = "微信视频号", DIRECT = "视频直链";
    static final String UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
    static final String WEB = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
    static final String SOURCE = "https://github.com/cncfeso/video-downloader/tree/android-v1.0.1/android";
    static final String DESTINATION = "Movies/视频下载器";
    private static final Pattern LINK = Pattern.compile("(?i)https?://[^\\s\\u3000<>\\u201c\\u201d\"，。！？；【】（）「」《》、]+");
    final String site;
    final List<Variant> formats = new ArrayList<>();
    String title, author = "", cover = "", ref = "", agent = UA;
    long seconds;
    Bitmap poster;

    Media(String site, String title) {
        this.site = site;
        this.title = clean(title, 160);
        if (this.title.isEmpty()) this.title = site + "视频";
    }

    static class Variant {
        final String label;
        final String url;
        String audio = "";
        String alternate = "", audioAlternate = "";
        long bytes;
        // Metadata from the actual HTTP representation, never a site's estimated bitrate.
        long exactBytes;
        String validator;
        int width, height;
        boolean hls, estimate;
        Variant(String label, String url, long bytes) {
            this.label = label;
            this.url = url;
            this.bytes = Math.max(0, bytes);
        }
        String display() {
            return label + (bytes > 0 ? "  ·  " + (estimate ? "约 " : "") + size(bytes) : "");
        }
    }

    static class Problem extends IOException {
        Problem(String message) { super(message); }
    }

    static String clean(String name, int max) {
        if (name == null) return "";
        String value = name.replaceAll("[\\p{Cc}\\u202a-\\u202e\\u2066-\\u2069]+", " ")
                .replaceAll("\\s+", " ").trim();
        return value.substring(0, value.offsetByCodePoints(0, Math.min(max, value.codePointCount(0, value.length()))));
    }

    static String filename(String value) {
        String s = clean(value, 54).replaceAll("[\\\\/:*?\"<>|]", "_")
                .replaceAll("^\\.+|[ .]+$", "").trim();
        return s.isEmpty() ? "视频" : s;
    }

    static String link(String text) throws Problem {
        if (text == null || text.length() > 16384) throw new Problem("请粘贴一段较短的分享文案。");
        Matcher m = LINK.matcher(text.replaceAll("(?i)[,;]+(?=https?://)"," "));
        String first=null;
        while (m.find()) {
            String raw=m.group().replaceAll("[.,!;:、)\\]’》]+$", "");
            if (raw.length()>8192) throw new Problem("链接过长，请重新复制分享链接。");
            raw="https://"+raw.substring(raw.indexOf("://")+3);
            // Short-link identifiers and canonical platform paths end before CJK share copy.
            // Direct URLs can have real Unicode file names or query values.
            URL parsed=Net.check(raw);
            if (!DIRECT.equals(site(raw)) && parsed.getQuery()==null)
                raw=raw.replaceFirst("(?<=/|[a-zA-Z0-9_-])\\p{IsHan}.*$","");
            parsed=Net.check(raw);
            String ascii;
            try {
                ascii=parsed.toURI().toASCIIString();
                int end="https://".length()+parsed.getAuthority().length();
                ascii=ascii.substring(0,end).toLowerCase(Locale.ROOT)+ascii.substring(end);
            } catch (java.net.URISyntaxException e) { throw new Problem("链接格式有误，请重新复制。"); }
            if (first!=null && !first.equals(ascii)) throw new Problem("一次只能解析一条链接，请保留一个视频地址。");
            first=ascii;
        }
        if (first==null) throw new Problem("没找到链接。请从视频的分享菜单复制完整链接。");
        return Net.check(first).toString();
    }

    static String site(String url) throws Problem {
        String h = Net.check(url).getHost();
        if (Net.host(h, "douyin.com", "iesdouyin.com")) return DY;
        if (Net.host(h, "b23.tv", "bilibili.com", "bili2233.cn")) return BILI;
        if (Net.host(h, "xiaohongshu.com", "xhslink.com")) return XHS;
        if ("weixin.qq.com".equalsIgnoreCase(h) || "channels.weixin.qq.com".equalsIgnoreCase(h)) return WX;
        return DIRECT;
    }

    static String shareId(String url) throws Problem {
        URL u = Net.check(url);
        if (!"weixin.qq.com".equalsIgnoreCase(u.getHost()) || !u.getPath().matches("/sph/[a-zA-Z0-9_-]{1,128}/?"))
            throw new Problem("请复制带 weixin.qq.com/sph/ 的视频号分享链接。");
        return "https://weixin.qq.com" + u.getPath().replaceAll("/$", "");
    }

    static String size(long b) {
        if (b >= 1073741824L) return String.format(Locale.ROOT, "%.2f GB", b / 1073741824d);
        if (b >= 1048576) return String.format(Locale.ROOT, "%.1f MB", b / 1048576d);
        return Math.max(1, (b + 1023) / 1024) + " KB";
    }

    static String duration(long s) {
        return s >= 3600 ? String.format(Locale.ROOT, "%d:%02d:%02d", s/3600, s/60%60, s%60)
                : String.format(Locale.ROOT, "%d:%02d", s/60, s%60);
    }

    static String resolution(int w, int h) {
        if (w <= 0 || h <= 0) return "原视频";
        return Math.min(w,h) + "p  ·  " + w + " × " + h;
    }

    static String safeMessage(Throwable t) {
        if (t instanceof Problem) return t.getMessage();
        if (t instanceof java.net.SocketTimeoutException) return "连接超时，检查网络后重试。";
        if (t instanceof java.net.UnknownHostException) return "无法连接视频来源，请检查网络。";
        if (t instanceof javax.net.ssl.SSLException) return "无法建立安全连接，请检查网络和手机时间。";
        if (t instanceof java.io.FileNotFoundException) return "文件或链接已失效，请重新解析。";
        if (t instanceof SecurityException) return "系统拒绝了操作，请检查文件或应用权限。";
        if (t instanceof org.json.JSONException) return "平台未返回有效的视频信息，请登录后重试。";
        if (t.getMessage() != null && t.getMessage().contains("ENOSPC")) return "手机空间不足，请先清理空间。";
        return "操作未完成，请检查网络和可用空间后重新尝试。";
    }
}
