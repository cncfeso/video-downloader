package io.github.cncfeso.videodownloader;

import android.net.Uri;
import android.webkit.CookieManager;
import org.json.JSONObject;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

/** Only called after explicit per-link confirmation. See NOTICE.md for attribution. */
final class Channels {
    static final String YUANBAO = "https://yuanbao.tencent.com/";
    private static final String ORIGIN = "https://channels.weixin.qq.com";
    private static final String FEED = ORIGIN + "/finder-preview/pages/feed";
    private final Net net;

    Channels(Net net) { this.net = net; }

    private static String mediaUrl(String url) {
        return Resolver.allowed(url,"qq.com","qpic.cn","qlogo.cn","gtimg.com");
    }

    Media resolve(String share) throws Exception {
        String cookie = CookieManager.getInstance().getCookie(YUANBAO);
        if (cookie == null || cookie.isEmpty()) throw new Media.Problem("请先在应用内登录腾讯元宝，再解析视频号链接。");
        JSONObject body = new JSONObject().put("type","video_channel_url").put("url",share).put("scene",1);
        JSONObject result = new JSONObject(net.post(YUANBAO+"api/weixin/get_parse_result",YUANBAO+"chat",body,true));
        JSONObject parsed = result.optJSONObject("data");
        if (parsed==null || parsed.optString("playable_url").isEmpty())
            throw new Media.Problem("腾讯元宝未返回播放页，请完成登录并确认链接有效。");
        String url = parsed.getString("playable_url");
        Net.check(url);
        Uri preview = Uri.parse(url);
        if (!"channels.weixin.qq.com".equalsIgnoreCase(preview.getHost()) || !"/finder-preview/pages/feed".equals(preview.getPath()))
            throw new Media.Problem("平台返回了无法确认的播放页。");
        String token = preview.getQueryParameter("token");
        String eid = preview.getQueryParameter("eid");
        if (token==null || token.isEmpty() || eid==null || eid.isEmpty()) throw new Media.Problem("视频号的播放链接已失效。");
        String rid = Long.toHexString(System.currentTimeMillis()/1000)+"-"+UUID.randomUUID().toString().substring(0,8);
        String api = ORIGIN+"/finder-preview/api/feed/get_feed_info?_rid="+rid+"&_pageUrl="+Uri.encode(FEED);
        body = new JSONObject().put("baseReq",new JSONObject().put("generalToken",token)).put("exportId",eid);
        JSONObject response = new JSONObject(net.post(api,url,body,false));
        JSONObject data = response.optJSONObject("data");
        JSONObject feed = data == null ? null : data.optJSONObject("feedInfo");
        if (response.optInt("errCode") != 0 || feed == null) throw new Media.Problem("视频号未返回可用作品，请检查登录和访问权限。");
        Media m = new Media(Media.WX,feed.optString("description","视频号作品"));
        m.agent = Media.WEB; m.ref = url;
        m.cover = mediaUrl(feed.optString("coverUrl"));
        JSONObject author = data.optJSONObject("authorInfo");
        if (author != null) m.author = Media.clean(author.optString("nickname"),48);
        Set<String> used = new HashSet<>();
        for (String key : new String[]{"h264VideoInfo","h265VideoInfo",""}) {
            JSONObject info = key.isEmpty() ? feed : feed.optJSONObject(key);
            if (info == null) continue;
            String video = mediaUrl(info.optString("videoUrl"));
            if (video.isEmpty() || !used.add(video)) continue;
            int w=info.optInt("width"), h=info.optInt("height");
            String type = key.isEmpty() ? "" : (key.startsWith("h264") ? "H.264  ·  " : "H.265  ·  ");
            try (Net.Reply file = net.stream(video,m.agent,m.ref,"bytes=0-31")) {
                byte[] head = new byte[12];
                new java.io.DataInputStream(file.input()).readFully(head);
                if (head[4]!='f' || head[5]!='t' || head[6]!='y' || head[7]!='p') continue;
                Media.Variant v = new Media.Variant(type+Media.resolution(w,h), video, file.total()>0 ? file.total() : info.optLong("fileSize"));
                v.width=w; v.height=h;
                m.formats.add(v);
            } catch (java.io.IOException ignored) { net.ensure(); }
        }
        if (m.formats.isEmpty()) throw new Media.Problem("视频号没有提供可直接保存的 MP4。暂不支持加密或受限视频。");
        return m;
    }
}
