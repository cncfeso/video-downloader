package io.github.cncfeso.videodownloader;

import android.net.Uri;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.HashMap;
import java.util.Map;

/** Match the requested part. Use only the qualities listed for the current viewer. */
final class Bilibili {
    private static final String API = "https://api.bilibili.com/x/";
    private final Net net;

    Bilibili(Net net) { this.net = net; }

    private JSONObject api(String endpoint, String ref) throws Exception {
        JSONObject response = new JSONObject(net.text(API + endpoint, Media.WEB, ref));
        JSONObject data = response.optJSONObject("data");
        int code = response.optInt("code",-1);
        if (code == -404 || code == 62002) throw new Media.Problem("视频已失效或不可见。");
        if (code != 0 || data == null || !data.optString("v_voucher","").isEmpty() || data.optInt("is_preview") != 0 || data.optBoolean("is_preview"))
            throw new Media.Problem("哔哩哔哩未提供完整播放地址，请确认观看权限或先登录。");
        return data;
    }

    Media resolve(String url) throws Exception {
        Uri uri = Uri.parse(url);
        String id = Resolver.find(uri.getPath(), "/(?:video|s/video)/((?:BV[0-9a-zA-Z]{10})|(?:av\\d{1,18}))(?:/|$)");
        if (id.isEmpty()) throw new Media.Problem("请复制哔哩哔哩单个视频的链接。");
        String arg = id.regionMatches(true,0,"BV",0,2) ? "bvid=BV"+id.substring(2) : "aid="+id.substring(2);
        String p = uri.getQueryParameter("p");
        if (p != null && !p.matches("[1-9]\\d{0,4}")) throw new Media.Problem("分 P 参数无效，请从对应分集重新分享。");
        int index = p == null ? 1 : Integer.parseInt(p);
        String ref = "https://www.bilibili.com/video/" + id + (index==1 ? "/" : "/?p="+index);
        JSONObject view = api("web-interface/view?" + arg, ref);
        JSONObject rights = view.optJSONObject("rights");
        if ((rights != null && (rights.optInt("pay") != 0 || rights.optInt("ugc_pay") != 0 ||
                rights.optInt("is_stein_gate") != 0 || rights.optInt("download",1)==0)) ||
                view.optBoolean("is_upower_exclusive") || !view.optString("redirect_url","").isEmpty())
            throw new Media.Problem("此作品未开放普通视频下载，或属于付费、互动内容。");
        JSONArray pages = view.optJSONArray("pages");
        JSONObject page = pages == null ? null : pages.optJSONObject(index-1);
        if (page == null || page.optLong("cid")<1) throw new Media.Problem("找不到指定分 P，请检查分享链接。");
        String title = view.optString("title");
        if (pages.length()>1) title += " · P"+index+" "+page.optString("part");
        Media m = new Media(Media.BILI,title);
        m.ref = ref; m.agent = Media.WEB;
        JSONObject owner = view.optJSONObject("owner");
        if (owner != null) m.author = Media.clean(owner.optString("name"),48);
        m.seconds = page.optLong("duration",view.optLong("duration"));
        m.cover = Resolver.secure(page.optString("first_frame"));
        if (m.cover.isEmpty()) m.cover = Resolver.secure(view.optString("pic"));
        String play = "player/playurl?" + arg + "&cid=" + page.optLong("cid");
        JSONObject data = api(play+"&fnval=4048&qn=80&fourk=1",ref);
        JSONObject dash = data.optJSONObject("dash");
        if (dash != null) tracks(m,dash);
        if (m.formats.isEmpty()) {
            if (data.optJSONArray("durl")==null) data = api(play+"&fnval=1&qn=64&platform=html5&high_quality=1",ref);
            JSONArray durl = data.optJSONArray("durl");
            if (durl != null && durl.length()==1 && !data.optString("format").contains("flv")) {
                JSONObject d = durl.getJSONObject(0);
                String target = address(d);
                if (!target.isEmpty()) m.formats.add(new Media.Variant("原视频  ·  MP4",target,d.optLong("size")));
            }
        }
        if (m.formats.isEmpty()) throw new Media.Problem("没有可用的完整视频，请确认观看权限。");
        Resolver.order(m);
        return m;
    }

    // Prefer a standard HTTPS CDN when available. Keep a distinct alternative for transport errors.
    private static String endpoint(JSONObject o,String skip) {
        JSONArray backups=o.optJSONArray("backupUrl");
        if (backups==null) backups=o.optJSONArray("backup_url");
        String fallback="";
        for (int i=-1;i<(backups==null ? 0 : backups.length());i++) {
            String url=Resolver.secure(i<0 ? o.optString("baseUrl",o.optString("base_url",o.optString("url"))) : backups.optString(i));
            if (url.isEmpty() || url.equals(skip)) continue;
            int port=Uri.parse(url).getPort();
            if (port==-1 || port==443) return url;
            if (fallback.isEmpty()) fallback=url;
        }
        return fallback;
    }
    private static String address(JSONObject o) { return endpoint(o,""); }
    private static String alt(JSONObject o) { return endpoint(o,address(o)); }

    private static int codec(JSONObject v) {
        String c = v.optString("codecs");
        if (c.startsWith("avc")) return 3;
        if (c.startsWith("hev") || c.startsWith("hvc")) return 2;
        return 0;
    }

    private static void tracks(Media m, JSONObject dash) {
        JSONArray videos = dash.optJSONArray("video");
        JSONArray audios = dash.optJSONArray("audio");
        if (videos == null || audios == null) return;
        JSONObject audio = null;
        for (int i=0; i<audios.length(); i++) {
            JSONObject candidate = audios.optJSONObject(i);
            if (candidate == null || !candidate.optString("codecs").startsWith("mp4a") ||
                    address(candidate).isEmpty() || candidate.has("drm")) continue;
            if (audio == null || candidate.optLong("bandwidth") > audio.optLong("bandwidth")) audio = candidate;
        }
        if (audio == null) return;
        Map<Integer,JSONObject> best = new HashMap<>();
        for (int i=0; i<videos.length(); i++) {
            JSONObject v = videos.optJSONObject(i);
            if (v == null || codec(v)==0 || address(v).isEmpty() || v.has("drm")) continue;
            int id = v.optInt("id");
            JSONObject current = best.get(id);
            if (current==null || codec(v)>codec(current)) best.put(id,v);
        }
        for (JSONObject v : best.values()) {
            int w = v.optInt("width"), h = v.optInt("height");
            long size = v.optLong("size") + audio.optLong("size");
            boolean estimate = v.optLong("size")==0 || audio.optLong("size")==0;
            if (estimate) size = m.seconds * (v.optLong("bandwidth")+audio.optLong("bandwidth")) / 8;
            Media.Variant fmt = new Media.Variant(Media.resolution(w,h),address(v),size);
            fmt.estimate=estimate; fmt.width=w; fmt.height=h;
            fmt.audio = address(audio); fmt.alternate = alt(v); fmt.audioAlternate = alt(audio);
            m.formats.add(fmt);
        }
    }
}
