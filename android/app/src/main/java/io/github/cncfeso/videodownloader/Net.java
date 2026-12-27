package io.github.cncfeso.videodownloader;

import android.webkit.CookieManager;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.GZIPInputStream;

/** Each operation owns a cancellable connection. Cookies are used only on explicit API/page requests. */
final class Net {
    private final AtomicBoolean cancelled = new AtomicBoolean();
    private volatile HttpURLConnection active;

    static boolean host(String value, String... roots) {
        if (value == null) return false;
        String h = value.toLowerCase(Locale.ROOT);
        for (String root : roots) if (h.equals(root) || h.endsWith("." + root)) return true;
        return false;
    }

    static URL check(String raw) throws Media.Problem {
        try {
            if (raw == null || raw.length() > 16384 || raw.contains("\\") || raw.contains("\r") || raw.contains("\n"))
                throw new IllegalArgumentException();
            URI uri = new URI(raw);
            String h = uri.getHost();
            int port=uri.getPort();
            boolean mediaPort=(port==4483 || port==8082) && host(h,"bilivideo.cn","mountaintoys.cn");
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getRawUserInfo() != null ||
                h == null || !h.contains(".") || h.endsWith(".") || h.matches("[.0-9]+") ||
                host(h, "local", "localhost", "internal", "lan") ||
                (port != -1 && port != 443 && !mediaPort))
                throw new IllegalArgumentException();
            return uri.toURL();
        } catch (Exception e) { throw new Media.Problem("请使用有效的 HTTPS 视频链接。"); }
    }

    private static void checkNetwork(URL url) throws IOException {
        for (InetAddress address : InetAddress.getAllByName(url.getHost())) {
            byte[] b = address.getAddress();
            if (address.isAnyLocalAddress() || address.isLinkLocalAddress() || address.isLoopbackAddress() ||
                address.isSiteLocalAddress() || address.isMulticastAddress() ||
                (b.length == 16 && (b[0] & 0xfe) == 0xfc) ||
                (b.length == 4 && (b[0] & 255) == 100 && (b[1] & 0xc0) == 0x40))
                throw new Media.Problem("不支持本地网络地址。");
        }
    }

    void cancel() {
        cancelled.set(true);
        HttpURLConnection c = active;
        if (c != null) new Thread(c::disconnect, "cancel-connection").start();
    }

    void ensure() throws InterruptedIOException {
        if (cancelled.get() || Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
    }

    static final class Reply implements Closeable {
        final HttpURLConnection connection;
        final int code;
        final String url;
        final String type;
        final long length;
        private InputStream stream;

        Reply(HttpURLConnection c, int code) { this(c,code,c.getURL().toString()); }

        Reply(HttpURLConnection c, int code, String address) {
            this.connection = c;
            this.code = code;
            url = address;
            type = String.valueOf(c.getContentType()).toLowerCase(Locale.ROOT);
            length = c.getContentLengthLong();
        }

        InputStream input() throws IOException {
            if (stream == null) {
                stream = connection.getInputStream();
                if ("gzip".equalsIgnoreCase(connection.getContentEncoding())) stream = new GZIPInputStream(stream);
            }
            return stream;
        }

        byte[] bytes(int limit) throws IOException {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] chunk = new byte[16384];
            InputStream in = input();
            int n;
            while ((n = in.read(chunk)) != -1) {
                if (n + out.size() > limit) throw new Media.Problem("页面或播放列表过大，请换一条分享链接。");
                out.write(chunk, 0, n);
            }
            return out.toByteArray();
        }

        String body() throws IOException { return new String(bytes(6*1024*1024), StandardCharsets.UTF_8); }

        long total() {
            if (code != 206) return length;
            String s = connection.getHeaderField("Content-Range");
            if (s != null) try { return Long.parseLong(s.substring(s.lastIndexOf('/') + 1)); }
            catch (NumberFormatException ignored) {}
            return -1;
        }

        String validator() {
            String etag=connection.getHeaderField("ETag");
            if (etag!=null && !etag.startsWith("W/") && !etag.isEmpty()) return etag;
            return connection.getHeaderField("Last-Modified");
        }

        @Override public void close() {
            connection.disconnect();
            if (stream != null) try { stream.close(); } catch (IOException ignored) {}
        }
    }

    static final class HttpProblem extends Media.Problem {
        final int code;
        HttpProblem(int code) {
            super(code == 401 ? "请先登录对应平台，再重新解析。" :
                  code == 403 || code == 412 ? "平台拒绝了请求，请重新复制链接或登录后再试。" :
                  code == 404 || code == 410 ? "链接失效或作品已删除，请重新复制链接。" :
                  code == 429 ? "请求过于频繁，请稍后再试。" : "视频来源暂时不可用（HTTP " + code + "）。");
            this.code = code;
        }
    }

    Reply stream(String raw, String agent, String ref, String range) throws IOException {
        return request(raw, agent, ref, range, null, false);
    }

    Reply page(String raw, String agent, String ref) throws IOException {
        return request(raw, agent, ref, "", null, true);
    }

    String text(String url, String ua, String ref) throws IOException {
        try (Reply r = page(url, ua, ref)) { return r.body(); }
    }

    String post(String url, String ref, JSONObject data, boolean auth) throws IOException {
        try (Reply r = request(url, Media.WEB, ref, "", data, auth)) { return r.body(); }
    }

    private Reply request(String url, String agent, String ref, String range, JSONObject json, boolean session) throws IOException {
        URL dest = check(url);
        String originalHost = dest.getHost().toLowerCase(Locale.ROOT);
        boolean shortLink=session && json==null && host(originalHost,"b23.tv","bili2233.cn","v.douyin.com","xhslink.com");
        for (int hop = 0; hop < 8; hop++) {
            ensure();
            checkNetwork(dest);
            ensure();
            HttpURLConnection c = (HttpURLConnection) dest.openConnection();
            active = c;
            try {
                c.setConnectTimeout(12000);
                c.setReadTimeout(range.isEmpty() ? 20000 : 15000);
                c.setUseCaches(false);
                c.setInstanceFollowRedirects(false);
                c.setRequestProperty("User-Agent", agent);
                c.setRequestProperty("Accept", json != null ? "application/json" : "*/*");
                c.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
                c.setRequestProperty("Accept-Encoding", "identity");
                if (!range.isEmpty()) c.setRequestProperty("Range", range);
                if (!ref.isEmpty() && (hop == 0 || dest.getHost().equalsIgnoreCase(originalHost)))
                    c.setRequestProperty("Referer", ref);
                boolean signedIn = session && hop == 0 && (host(originalHost, "bilibili.com", "xiaohongshu.com", "douyin.com", "iesdouyin.com")
                        || originalHost.equals("yuanbao.tencent.com"));
                if (signedIn) {
                    String cookies = CookieManager.getInstance().getCookie(dest.toString());
                    if (cookies != null && !cookies.isEmpty()) c.setRequestProperty("Cookie", cookies);
                }
                if (json != null) {
                    c.setRequestMethod("POST");
                    c.setRequestProperty("Content-Type", "application/json");
                    c.setRequestProperty("Origin", "https://" + originalHost);
                    if (signedIn) c.setRequestProperty("x-source", "web");
                    c.setDoOutput(true);
                    byte[] payload = json.toString().getBytes(StandardCharsets.UTF_8);
                    c.setFixedLengthStreamingMode(payload.length);
                    try (OutputStream out = c.getOutputStream()) { out.write(payload); }
                }
                int code = c.getResponseCode();
                ensure();
                if (code >= 300 && code < 400 && json == null) {
                    String loc = c.getHeaderField("Location");
                    if (loc == null) throw new HttpProblem(code);
                    dest = check(new URL(dest, loc).toString());
                    if (shortLink && canonicalWork(dest)) {
                        // Preserve part and sharing parameters. The resolver will load the actual work
                        // as a fresh, origin-scoped request, including only its own app session.
                        return new Reply(c,code,dest.toString());
                    }
                    c.disconnect();
                    continue;
                }
                if (code != 200 && code != 206) throw new HttpProblem(code);
                return new Reply(c, code);
            } catch (IOException | RuntimeException e) {
                c.disconnect();
                throw e;
            }
        }
        throw new Media.Problem("链接跳转过多，请重新复制作品链接。");
    }

    private static boolean canonicalWork(URL target) {
        String h=target.getHost(), p=target.getPath();
        return host(h,"bilibili.com") && p.matches("/(?:s/)?video/(?:BV[A-Za-z0-9]+|av[0-9]+)/?.*")
            || host(h,"douyin.com","iesdouyin.com") && p.matches("/(?:share/)?(?:video|note)/[0-9]+/?.*")
            || host(h,"xiaohongshu.com") && p.matches("/(?:explore|discovery/item)/[0-9a-fA-F]{16,32}/?");
    }
}
