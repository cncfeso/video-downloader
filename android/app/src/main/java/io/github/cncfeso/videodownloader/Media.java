package io.github.cncfeso.videodownloader;

import android.graphics.Bitmap;
import java.io.IOException;
import org.json.JSONObject;
import org.json.JSONArray;
import org.json.JSONException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** UI metadata and temporary stream addresses. Never serialize these objects. */
final class Media {
    static final String BILI = "哔哩哔哩", DY = "抖音", XHS = "小红书", WX = "微信视频号", DIRECT = "视频直链";
    static final String UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
    static final String WEB = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
    static final String SOURCE = "https://github.com/cncfeso/video-downloader/tree/android-v2.0.0/android";
    static final String DESTINATION = "Movies/视频下载器";
    final JSONObject source;
    final String site, title, author, cover, ref, agent;
    final long seconds;
    final List<Variant> formats = new ArrayList<>();
    Bitmap poster;

    Media(JSONObject source) throws JSONException {
        this.source=source;
        site=source.getString("site"); title=source.getString("title");
        author=source.optString("author"); cover=source.optString("cover");
        ref=source.optString("ref"); agent=source.optString("agent",UA);
        seconds=Math.round(source.optDouble("seconds",0));
        JSONArray rows=source.getJSONArray("formats");
        for (int i=0;i<rows.length();i++) formats.add(new Variant(rows.getJSONObject(i)));
    }

    static final class Variant {
        final String id, label, url, audio;
        final long bytes;
        final int width, height;
        final boolean hls, estimate;
        Variant(JSONObject source) throws JSONException {
            id=source.getString("id"); label=source.getString("label"); url=source.getString("url");
            audio=source.optString("audio"); bytes=source.optLong("bytes");
            width=source.optInt("width"); height=source.optInt("height");
            hls=source.optBoolean("hls"); estimate=source.optBoolean("estimate");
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
        try { return Core.value("filename",value); }
        catch (Problem ignored) { return "视频"; }
    }

    static String link(String text) throws Problem { return Core.value("link",text); }
    static String site(String url) throws Problem { return Core.value("site",url); }
    static String shareId(String url) throws Problem { return Core.value("share",url); }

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
