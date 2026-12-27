package io.github.cncfeso.videodownloader;

import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Bounded, unencrypted on-demand playlists with contiguous TS or fMP4 fragments. */
final class Hls {
    final List<String> parts = new ArrayList<>();
    boolean mp4;
    double seconds;

    private static String resolve(String base, String part) throws Exception {
        return Net.check(new URL(Net.check(base),part).toString()).toString();
    }

    private static String[] lines(Net.Reply response) throws Exception {
        String value = new String(response.bytes(2*1024*1024),java.nio.charset.StandardCharsets.UTF_8)
                .replace("\ufeff","").trim();
        if (!value.startsWith("#EXTM3U")) throw new Media.Problem("播放列表失效，请重新解析。");
        return value.split("\\r?\\n");
    }

    static void variants(Net net, Media media, String url) throws Exception {
        try (Net.Reply r = net.stream(url,media.agent,media.ref,"")) {
            String[] lines = lines(r);
            String pending=null;
            boolean master=false;
            for (String raw : lines) {
                String line = raw.trim();
                if (line.startsWith("#EXT-X-STREAM-INF:")) {
                    master=true;
                    pending=line;
                } else if (!line.isEmpty() && !line.startsWith("#") && pending!=null) {
                    if (pending.contains("AUDIO=")) { pending=null; continue; }
                    String dims = Resolver.find(pending,"RESOLUTION=(\\d{1,5}x\\d{1,5})");
                    String bw = Resolver.find(pending,"BANDWIDTH=(\\d{1,10})");
                    int w=0,h=0;
                    if (!dims.isEmpty()) {
                        String[] parts=dims.toLowerCase(Locale.ROOT).split("x");
                        w=Integer.parseInt(parts[0]); h=Integer.parseInt(parts[1]);
                    }
                    String label = w>0 ? Media.resolution(w,h) :
                            (!bw.isEmpty() ? "HLS  ·  " + Long.parseLong(bw)/1000 + " kbps" : "HLS 视频");
                    Media.Variant v=new Media.Variant(label,resolve(r.url,line),0);
                    v.hls=true; v.width=w; v.height=h;
                    media.formats.add(v);
                    if (media.formats.size()>=32) break;
                    pending=null;
                }
            }
            if (!master) {
                Hls list=parse(r.url,lines);
                media.seconds=Math.round(list.seconds);
                Media.Variant v=new Media.Variant("原视频  ·  HLS",url,0);
                v.hls=true; media.formats.add(v);
            }
            if (media.formats.isEmpty()) throw new Media.Problem("不支持分离音轨的 HLS 播放列表。");
            Resolver.order(media);
        }
    }

    static Hls load(Net net, Media m, String url) throws Exception {
        try (Net.Reply r=net.stream(url,m.agent,m.ref,"")) { return parse(r.url,lines(r)); }
    }

    private static Hls parse(String base, String[] lines) throws Exception {
        Hls playlist = new Hls();
        boolean complete=false;
        for (String raw : lines) {
            String line = raw.trim();
            if (line.isEmpty()) continue;
            if (line.startsWith("#EXT-X-KEY:") && !line.equals("#EXT-X-KEY:METHOD=NONE") ||
                    line.startsWith("#EXT-X-SESSION-KEY:"))
                throw new Media.Problem("这是加密播放列表，无法保存。");
            if (line.startsWith("#EXT-X-BYTERANGE") || line.equals("#EXT-X-DISCONTINUITY") ||
                    line.startsWith("#EXT-X-STREAM-INF") || line.startsWith("#EXT-X-GAP"))
                throw new Media.Problem("暂不支持这种分段格式。");
            if (line.startsWith("#EXT-X-MAP:")) {
                String address=Resolver.find(line,"URI=\"([^\"]+)\"");
                if (address.isEmpty() || line.contains("BYTERANGE") || !playlist.parts.isEmpty())
                    throw new Media.Problem("暂不支持多段初始化或字节范围播放列表。");
                playlist.mp4=true; playlist.parts.add(resolve(base,address));
            } else if (line.startsWith("#EXTINF:")) {
                String s=Resolver.find(line,"#EXTINF:([\\d.]+)");
                try { playlist.seconds+=Double.parseDouble(s); } catch (NumberFormatException ignored) {}
            } else if (line.startsWith("#EXT-X-ENDLIST")) { complete=true; break; }
            else if (!line.startsWith("#")) {
                if (playlist.parts.size()>=5000) throw new Media.Problem("播放列表过长，请选择较短的作品。");
                playlist.parts.add(resolve(base,line));
            }
        }
        if (!complete) throw new Media.Problem("暂不支持直播，请选择已结束的点播视频。");
        if (playlist.parts.size() <= (playlist.mp4 ? 1 : 0)) throw new Media.Problem("播放列表里没有视频片段。");
        return playlist;
    }
}
