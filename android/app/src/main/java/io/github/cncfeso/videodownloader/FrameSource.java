package io.github.cncfeso.videodownloader;

import android.graphics.Bitmap;
import android.media.MediaDataSource;
import android.media.MediaMetadataRetriever;
import java.io.IOException;
import java.io.InputStream;
import java.util.LinkedHashMap;
import java.util.Map;

/** Fetch only the byte ranges needed for a small thumbnail of an explicit MP4 link.
 * Never let a metadata decoder initiate network requests on its own. */
final class FrameSource extends MediaDataSource {
    private static final int CHUNK=192*1024, MAX_CHUNKS=5;
    private final Net net;
    private final Media media;
    private final Media.Variant source;
    private final Map<Long,byte[]> cache=new LinkedHashMap<>();
    private final long deadline=android.os.SystemClock.elapsedRealtime()+10000;

    private FrameSource(Net net, Media m) {
        this.net=net; media=m; source=m.formats.get(0);
    }

    static Bitmap firstFrame(Net net,Media media) {
        if (media.formats.isEmpty() || media.formats.get(0).hls || media.formats.get(0).bytes<=0) return null;
        MediaMetadataRetriever retriever=new MediaMetadataRetriever();
        try (FrameSource data=new FrameSource(net,media)) {
            retriever.setDataSource(data);
            return retriever.getScaledFrameAtTime(0,MediaMetadataRetriever.OPTION_CLOSEST_SYNC,768,432);
        } catch (RuntimeException ignored) { return null; }
        finally { try { retriever.release(); } catch (Exception ignored) {} }
    }

    @Override public synchronized int readAt(long position, byte[] output, int offset, int length) throws IOException {
        if (position<0 || position>=source.bytes) return -1;
        if (length==0) return 0;
        net.ensure();
        long start=(position/CHUNK)*CHUNK;
        byte[] bytes=cache.get(start);
        if (bytes==null) {
            if (cache.size()>=MAX_CHUNKS || android.os.SystemClock.elapsedRealtime()>deadline) return -1;
            int size=(int)Math.min(CHUNK,source.bytes-start);
            String range="bytes="+start+"-"+(start+size-1);
            try (Net.Reply r=net.stream(source.url,media.agent,media.ref,range)) {
                if (r.code!=206 || r.total()!=source.bytes) return -1;
                bytes=new byte[size];
                InputStream in=r.input();
                for (int n=0; n<size;) {
                    int read=in.read(bytes,n,size-n);
                    if (read<1) return -1;
                    n+=read;
                }
                cache.put(start,bytes);
            }
        }
        int skip=(int)(position-start);
        int size=Math.min(length,bytes.length-skip);
        System.arraycopy(bytes,skip,output,offset,size);
        return size;
    }

    @Override public long getSize() { return source.bytes; }
    @Override public synchronized void close() { cache.clear(); }
}
