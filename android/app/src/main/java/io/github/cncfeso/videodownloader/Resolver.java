package io.github.cncfeso.videodownloader;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
/** Poster loading stays on the platform bitmap decoder. */
final class Resolver {
    private final Net net;
    Resolver(Net net) { this.net = net; }
    Media resolve(String link, boolean tencent) throws Exception { return Core.resolve(net,link,tencent); }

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
