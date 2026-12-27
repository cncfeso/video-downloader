package io.github.cncfeso.videodownloader;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.text.Html;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;
import java.io.IOException;
import java.net.URL;
import java.util.Collections;
import java.util.Iterator;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** A single submitted work, with no remote parsing service except the opt-in Tencent flow. */
final class Resolver {
    final Net net;
    Resolver(Net net) { this.net = net; }

    Media resolve(String link, boolean allowTencent) throws Exception {
        String site = Media.site(link);
        Media result;
        switch (site) {
            case Media.WX:
                if (!allowTencent) throw new Media.Problem("需要先同意使用腾讯元宝解析。");
                result = new Channels(net).resolve(Media.shareId(link));
                break;
            case Media.BILI: result = new Bilibili(net).resolve(expand(link, site)); break;
            case Media.DY: result = douyin(expand(link, site)); break;
            case Media.XHS: result = xhs(expand(link, site)); break;
            default: result = direct(link);
        }
        net.ensure();
        if (result.formats.isEmpty()) throw new Media.Problem("找不到可保存的视频，请确认作品可以正常观看。");
        return result;
    }

    private String expand(String raw, String site) throws IOException {
        URL u = Net.check(raw);
        if (!Net.host(u.getHost(), "b23.tv", "bili2233.cn", "v.douyin.com", "xhslink.com")) return raw;
        try (Net.Reply page = net.page(raw, Media.UA, "")) {
            if (!Media.site(page.url).equals(site)) throw new Media.Problem("分享链接没有跳转到对应平台。");
            return page.url;
        }
    }

    static String secure(String s) {
        if (s == null || s.equals("null")) return "";
        if (s.startsWith("//")) s = "https:" + s;
        if (s.startsWith("http://")) s = "https://" + s.substring(7);
        try { return Net.check(s).toString(); } catch (Exception e) { return ""; }
    }

    static String allowed(String raw, String... domains) {
        String s = secure(raw);
        if (s.isEmpty()) return "";
        return Net.host(Uri.parse(s).getHost(), domains) ? s : "";
    }

    static String first(JSONArray urls) {
        if (urls != null) for (int i = 0; i < urls.length(); i++) {
            String u = secure(urls.optString(i));
            if (!u.isEmpty()) return u;
        }
        return "";
    }

    static String find(String source, String regex) {
        if (source == null) return "";
        Matcher m = Pattern.compile(regex, Pattern.CASE_INSENSITIVE).matcher(source);
        return m.find() ? m.group(1) : "";
    }

    private static JSONObject assignment(String page, String key) throws Exception {
        Matcher m = Pattern.compile("(?:window\\.)?" + Pattern.quote(key) + "\\s*=\\s*(?=\\{)").matcher(page);
        if (!m.find()) return new JSONObject();
        // Some pages use the JavaScript literal undefined outside quoted JSON.
        String data = page.substring(m.end()).replaceAll("([:,\\[])\\s*undefined(?=\\s*[,}\\]])","$1null");
        Object root = new JSONTokener(data).nextValue();
        return root instanceof JSONObject ? (JSONObject) root : new JSONObject();
    }

    private static String meta(String page, String key) {
        Matcher tags = Pattern.compile("(?is)<meta\\s[^>]{1,16384}>").matcher(page);
        while (tags.find()) {
            String tag = tags.group();
            if (!key.equalsIgnoreCase(find(tag,"(?:name|property)\\s*=\\s*['\"]([^'\"]+)['\"]"))) continue;
            String value = find(tag, "content\\s*=\\s*['\"]([^'\"]+)['\"]");
            return Html.fromHtml(value, Html.FROM_HTML_MODE_LEGACY).toString().trim();
        }
        return "";
    }

    private Media douyin(String raw) throws Exception {
        Uri uri = Uri.parse(raw);
        String id = find(uri.getPath(), "/(?:video|note|slides)/(\\d{8,24})(?:/|$)");
        if (id.isEmpty()) id = uri.getQueryParameter("modal_id");
        if (id == null || !id.matches("[0-9]{8,24}")) throw new Media.Problem("请打开一条抖音视频，复制作品分享链接。");
        String ref = "https://www.iesdouyin.com/share/video/" + id + "/";
        String html = net.text(ref, Media.UA, "https://www.iesdouyin.com/");
        JSONObject loader = assignment(html, "_ROUTER_DATA").optJSONObject("loaderData");
        JSONObject item = null;
        if (loader != null) {
            Iterator<String> keys = loader.keys();
            while (keys.hasNext()) {
                JSONObject entry = loader.optJSONObject(keys.next());
                JSONObject res = entry == null ? null : entry.optJSONObject("videoInfoRes");
                JSONArray list = res == null ? null : res.optJSONArray("item_list");
                if (list == null) continue;
                for (int i = 0; i < list.length(); i++) {
                    JSONObject it = list.optJSONObject(i);
                    if (it != null && id.equals(it.optString("aweme_id"))) { item = it; break; }
                }
                if (item != null) break;
            }
        }
        if (item == null) throw new Media.Problem("抖音未返回作品，请检查链接是否有效，或在平台页面完成验证后重试。");
        if (item.optJSONArray("images") != null && item.optJSONArray("images").length() > 0)
            throw new Media.Problem("这是一条图文作品，请换一条视频链接。");
        JSONObject control = item.optJSONObject("video_control");
        if (control != null && !control.optBoolean("allow_download", true))
            throw new Media.Problem("该作品未开放下载。");
        JSONObject v = item.optJSONObject("video");
        if (v == null) throw new Media.Problem("没有找到这条作品的视频。");
        Media result = new Media(Media.DY, item.optString("desc", "抖音视频"));
        result.ref = ref;
        JSONObject author = item.optJSONObject("author");
        result.author = author == null ? "" : Media.clean(author.optString("nickname"), 48);
        result.seconds = v.optLong("duration") / 1000;
        JSONObject cover = v.optJSONObject("cover");
        if (cover != null) result.cover = first(cover.optJSONArray("url_list"));
        JSONArray rates = v.optJSONArray("bit_rate");
        if (rates != null) for (int i=0; i<rates.length(); i++) {
            JSONObject rate = rates.optJSONObject(i);
            if (rate != null) addDy(result, rate.optJSONObject("play_addr"), 0, 0);
        }
        addDy(result, v.optJSONObject("play_addr"), v.optInt("width"), v.optInt("height"));
        order(result);
        return result;
    }

    private void addDy(Media result, JSONObject addr, int w, int h) {
        if (addr == null || addr.optBoolean("is_hls")) return;
        String url = allowed(first(addr.optJSONArray("url_list")), "douyinvod.com","douyin.com","snssdk.com","bytecdn.cn","bytedance.com","iesdouyin.com","zjcdn.com");
        if (url.isEmpty()) return;
        add(result, url, addr.optInt("width",w), addr.optInt("height",h), addr.optLong("data_size"));
    }

    private Media xhs(String raw) throws Exception {
        String id = find(Uri.parse(raw).getPath(), "/(?:explore|discovery/item|user/profile/[^/]+|item)/([0-9a-f]{16,32})(?:/|$)");
        if (id.isEmpty()) throw new Media.Problem("请复制一篇小红书视频笔记的完整分享链接。");
        String html;
        try (Net.Reply response=net.page(raw,Media.WEB,"https://www.xiaohongshu.com/")) {
            Uri landed=Uri.parse(response.url);
            if (!Net.host(landed.getHost(),"xiaohongshu.com")) throw new Media.Problem("未能打开小红书笔记。");
            String path=landed.getPath();
            if (path!=null && path.startsWith("/404"))
                throw new Media.Problem("小红书显示笔记不可用。请从原笔记重新分享，保留完整链接。");
            if (path!=null && (path.startsWith("/login") || path.startsWith("/auth")))
                throw new Media.Problem("小红书要求先登录，请登录后重新解析。");
            html=response.body();
        }
        JSONObject root = assignment(html,"__INITIAL_STATE__").optJSONObject("note");
        JSONObject map = root == null ? null : root.optJSONObject("noteDetailMap");
        JSONObject detail = map == null ? null : map.optJSONObject(id);
        JSONObject note = detail == null ? null : detail.optJSONObject("note");
        if (note != null && "normal".equals(note.optString("type"))) throw new Media.Problem("这是图文笔记，请换一篇视频笔记。");
        String title = note == null ? "" : note.optString("title").trim();
        if (title.isEmpty() && note != null) title = note.optString("desc");
        if (title.isEmpty()) title = meta(html, "og:title");
        Media result = new Media(Media.XHS, title.isEmpty() ? "小红书视频" : title);
        result.ref = "https://www.xiaohongshu.com/";
        result.agent = Media.WEB;
        result.cover = secure(meta(html, "og:image"));
        if (note != null) {
            JSONObject user = note.optJSONObject("user");
            if (user != null) result.author = Media.clean(user.optString("nickname"),48);
            JSONObject video = note.optJSONObject("video");
            JSONObject media = video == null ? null : video.optJSONObject("media");
            JSONObject stream = media == null ? null : media.optJSONObject("stream");
            if (stream != null) for (String codec : new String[]{"h264","h265","av1"}) {
                JSONArray items = stream.optJSONArray(codec);
                if (items == null) continue;
                for (int i=0; i<items.length(); i++) {
                    JSONObject v = items.optJSONObject(i);
                    if (v == null || v.optBoolean("isDrm",false)) continue;
                    String url = xhsMedia(v.optString("masterUrl", v.optString("master_url")));
                    JSONArray backups=v.optJSONArray("backupUrls");
                    if (backups==null) backups=v.optJSONArray("backup_urls");
                    if (url.isEmpty()) url = xhsMedia(first(backups));
                    if (url.isEmpty()) continue;
                    add(result, url, v.optInt("width"), v.optInt("height"), v.optLong("size"));
                    result.seconds = Math.max(result.seconds, v.optLong("duration") / 1000);
                }
            }
        }
        if (result.formats.isEmpty()) {
            for (String tag : new String[]{"og:video:secure_url","og:video","og:video:url"}) {
                String url = xhsMedia(meta(html, tag));
                if (!url.isEmpty()) { add(result,url,0,0,0); break; }
            }
        }
        if (result.formats.isEmpty()) throw new Media.Problem("未找到可用视频。请保留分享链接里的参数，确认是视频笔记，必要时登录小红书。");
        order(result);
        return result;
    }

    private static String xhsMedia(String url) {
        return allowed(url,"xhscdn.com","xiaohongshu.com","xhslink.com","xhscdn.net");
    }

    private static void add(Media media, String url, int w, int h, long size) {
        for (Media.Variant existing : media.formats)
            if (url.equals(existing.url) || (w>0 && h>0 && w==existing.width && h==existing.height)) return;
        Media.Variant v = new Media.Variant(Media.resolution(w,h),url,size);
        v.width = w; v.height = h;
        v.hls = url.toLowerCase(Locale.ROOT).contains(".m3u8");
        media.formats.add(v);
    }

    static void order(Media media) {
        Collections.sort(media.formats, (a,b) -> Long.compare((long)b.width*b.height, (long)a.width*a.height));
    }

    private Media direct(String raw) throws Exception {
        Uri uri = Uri.parse(raw);
        String name = uri.getLastPathSegment();
        if (name == null || name.isEmpty()) name = "网络视频";
        String title = name.replaceFirst("(?i)\\.(mp4|m4v|mov|m3u8)$","");
        Media media = new Media(Media.DIRECT, title);
        media.author = uri.getHost();
        if (uri.getPath().toLowerCase(Locale.ROOT).endsWith(".m3u8")) {
            Hls.variants(net,media,raw);
            return media;
        }
        try (Net.Reply r = net.stream(raw,media.agent,"","bytes=0-2047")) {
            if (r.type.contains("mpegurl")) {
                r.close();
                Hls.variants(net,media,raw);
                return media;
            }
            byte[] bytes = new byte[16];
            int n=0, count;
            while (n<bytes.length && (count=r.input().read(bytes,n,bytes.length-n))>0) n+=count;
            if (n < 12 || bytes[4]!='f' || bytes[5]!='t' || bytes[6]!='y' || bytes[7]!='p')
                throw new Media.Problem("这个地址没有返回 MP4 视频。请用支持的平台分享链接或 HTTPS 视频直链。");
            Media.Variant direct=new Media.Variant("原视频  ·  MP4",raw,r.total());
            direct.exactBytes=direct.bytes;
            direct.validator=r.validator();
            media.formats.add(direct);
        }
        return media;
    }

    Bitmap poster(Media media) {
        if (Media.DIRECT.equals(media.site)) return FrameSource.firstFrame(net,media);
        if (media.cover == null || media.cover.isEmpty()) return null;
        try (Net.Reply r = net.stream(media.cover, media.agent, media.ref, "")) {
            if (r.length > 5*1024*1024) return null;
            byte[] bytes = r.bytes(5*1024*1024);
            BitmapFactory.Options o = new BitmapFactory.Options();
            o.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes,0,bytes.length,o);
            if (o.outWidth<=0 || o.outHeight<=0 || o.outWidth>24000 || o.outHeight>24000) return null;
            o.inSampleSize=1;
            while (Math.max(o.outWidth,o.outHeight)/o.inSampleSize>1024) o.inSampleSize*=2;
            o.inJustDecodeBounds=false;
            return BitmapFactory.decodeByteArray(bytes,0,bytes.length,o);
        } catch (Exception ignored) { return null; }
    }
}
