package io.github.cncfeso.videodownloader;

import android.content.Context;
import android.os.SystemClock;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.nio.file.Files;

/** One user-initiated task. In-memory authorization and app-private partial files only. */
final class Transfer {
    final Media media;
    final Media.Variant format;
    final Context app;
    private final File dir;
    File readyFile;
    String saveAs;
    volatile String status = "准备下载";
    volatile long completed, total;
    volatile boolean paused, cancelled;
    volatile Net connection;
    volatile Runnable changed;
    private long lastUpdate;
    private String lastMessage="";
    private final byte[] buffer = new byte[128*1024];

    Transfer(Context c, Media media, Media.Variant format) {
        app=c.getApplicationContext();
        this.media=media;
        this.format=format;
        dir=new File(app.getCacheDir(),"current-transfer");
    }

    static void clearFiles(Context c) {
        File dir=new File(c.getCacheDir(),"current-transfer");
        for (String name : new String[]{"video.part","audio.part","part.tmp","complete.mp4"}) {
            File file=new File(dir,name);
            if (file.isFile()) file.delete();
        }
        dir.delete();
    }

    private void signal() {
        Runnable r=changed;
        if (r!=null) r.run();
    }

    synchronized void toggle() {
        if (cancelled) return;
        paused=!paused;
        if (paused && connection!=null) connection.cancel();
        notifyAll();
        signal();
    }

    synchronized void cancel() {
        cancelled=true;
        if (connection!=null) connection.cancel();
        notifyAll();
        signal();
    }

    synchronized void checkpoint() throws InterruptedIOException {
        try { while (paused && !cancelled) wait(); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); throw new InterruptedIOException(); }
        if (cancelled || Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
    }

    void progress(String message, long amount, long expected) {
        status=message; completed=amount; total=expected;
        long now=SystemClock.elapsedRealtime();
        if (now-lastUpdate>=240 || !message.equals(lastMessage)) {
            lastMessage=message; lastUpdate=now;
            signal();
        }
    }

    int percent() {
        long size=total, n=completed;
        return size>0 ? (int)Math.min(100, Math.max(0,n*100.0/size)) : -1;
    }

    String description() {
        if (cancelled) return "正在取消";
        if (paused) return "下载已暂停";
        int p=percent();
        return status+(p>=0 ? "  "+p+"%" : "");
    }

    private void space(long expected) throws Media.Problem {
        long available=dir.getUsableSpace();
        if (available>0 && available < 8L*1024*1024+Math.max(0,expected))
            throw new Media.Problem("可用存储空间不足，请清理空间或选择较低清晰度。");
    }

    private static boolean retryable(IOException e) {
        if (e instanceof Net.HttpProblem) {
            int code=((Net.HttpProblem)e).code;
            return code>=500 || code==408 || code==416;
        }
        return !(e instanceof Media.Problem) && !(e instanceof javax.net.ssl.SSLException)
                && (e.getMessage()==null || !e.getMessage().contains("ENOSPC"));
    }

    private void backoff(IOException e, int failures) throws IOException, InterruptedException {
        if (!retryable(e) || failures>=2) throw e;
        int delay=failures==0 ? 2 : 5;
        progress("连接中断，"+delay+" 秒后重试",0,0);
        synchronized (this) {
            if (!cancelled && !paused) wait(delay*1000L);
        }
        checkpoint();
    }

    private void copy(String primary, String alternate, File dest, String stage, int part, int parts) throws Exception {
        String url=primary;
        String validator=null;
        int failures=0;
        while (true) {
            checkpoint();
            long offset=dest.length();
            if (offset>0 && validator==null) {
                Files.deleteIfExists(dest.toPath());
                offset=0;
            }
            Net current = new Net();
            connection=current;
            try (Net.Reply r=current.stream(url,media.agent,media.ref,offset>0 ? "bytes="+offset+"-" : "")) {
                String etag=r.validator();
                if (r.code==206) {
                    String range=r.connection.getHeaderField("Content-Range");
                    if (range==null || !range.startsWith("bytes "+offset+"-"))
                        throw new Media.Problem("来源返回了不连续的视频数据。");
                    if (offset>0 && !validator.equals(etag)) {
                        validator=null;
                        continue;
                    }
                } else offset=0;
                validator=etag;
                if (r.type.contains("text/html") || r.type.contains("application/json") || r.type.contains("mpegurl"))
                    throw new Media.Problem("该链接没有返回视频数据，请重新解析。");
                long expected=r.total();
                boolean direct=parts==0 && primary.equals(format.url) && url.equals(primary);
                if (direct && (format.exactBytes>0 && expected>0 && format.exactBytes!=expected ||
                        format.validator!=null && etag!=null && !format.validator.equals(etag)))
                    throw new Media.Problem("视频来源已变化，已停止保存。请重新解析链接。");
                if (r.code==206 && expected<=0) throw new Media.Problem("无法确认分段下载的完整长度，请重新解析。");
                if (expected>offset) space(expected-offset);
                long pos=offset;
                try (FileOutputStream out=new FileOutputStream(dest,offset>0)) {
                    InputStream input=r.input();
                    int n;
                    while ((n=input.read(buffer))!=-1) {
                        current.ensure();
                        checkpoint();
                        out.write(buffer,0,n);
                        pos+=n;
                        if (parts>0) progress(stage,part*1000L+(expected>0?Math.min(1000,pos*1000L/expected):0),parts*1000L);
                        else progress(stage,pos,expected);
                    }
                }
                current.ensure();
                if (pos<=0 || expected>0 && pos!=expected) throw new IOException("incomplete transfer");
                if (direct && format.exactBytes>0 && pos!=format.exactBytes)
                    throw new Media.Problem("视频长度与解析时不一致，请重新解析。");
                return;
            } catch (IOException e) {
                boolean stopped=paused;
                try { current.ensure(); } catch (InterruptedIOException ignored) { stopped=true; }
                checkpoint();
                if (stopped) continue;
                if (e instanceof Net.HttpProblem && ((Net.HttpProblem)e).code==416) validator=null;
                if (!alternate.isEmpty() && url.equals(primary) && !alternate.equals(primary)) {
                    url=alternate; validator=null; continue;
                }
                backoff(e,failures++);
            } finally { connection=null; }
        }
    }

    private Hls playlist() throws Exception {
        int failures=0;
        while (true) {
            checkpoint();
            Net current=new Net();
            connection=current;
            try { return Hls.load(current,media,format.url); }
            catch (IOException e) {
                boolean interrupted=paused;
                try { current.ensure(); } catch (InterruptedIOException ignored) { interrupted=true; }
                checkpoint();
                if (!interrupted) backoff(e,failures++);
            } finally { connection=null; }
        }
    }

    History.Saved execute() throws Exception {
        if (readyFile!=null) {
            File verified=readyFile;
            readyFile=null;
            try {
                checkpoint();
                if (!verified.isFile()) throw new Media.Problem("临时文件已清理，请重新下载。");
                return History.publish(app,verified,media,this);
            } catch (History.NameConflict e) { readyFile=verified; throw e; }
            finally { if (readyFile==null) clearFiles(app); }
        }
        clearFiles(app);
        if (!dir.mkdirs() && !dir.isDirectory()) throw new Media.Problem("无法创建下载目录。");
        File video=new File(dir,"video.part"), audio=new File(dir,"audio.part");
        File target=new File(dir,"complete.mp4");
        boolean split=!format.audio.isEmpty();
        Hls hls=null;
        try {
            checkpoint();
            space(format.bytes>0 && format.bytes<Long.MAX_VALUE/2 ? format.bytes*2 : 0);
            if (format.hls) {
                hls=playlist();
                File fragment=new File(dir,"part.tmp");
                int count=hls.parts.size();
                try (FileOutputStream output=new FileOutputStream(video)) {
                    for (int i=0;i<count;i++) {
                        String label="正在下载片段 "+(i+1)+"/"+count;
                        copy(hls.parts.get(i),"",fragment,label,i,count);
                        checkpoint();
                        Mux.checkPart(fragment,hls.mp4,i,this);
                        Files.copy(fragment.toPath(),output);
                        Files.delete(fragment.toPath());
                    }
                }
                progress("正在合并片段",0,0);
                space(video.length());
                Mux.combine(video,null,target,this,!hls.mp4);
                Files.deleteIfExists(video.toPath());
            } else {
                copy(format.url,format.alternate,video,split ? "正在下载画面" : "正在下载视频",0,0);
                if (split) {
                    copy(format.audio,format.audioAlternate,audio,"正在下载声音",0,0);
                    checkpoint();
                    progress("正在合并音视频",0,0);
                    space(video.length()+audio.length());
                    Mux.combine(video,audio,target,this,false);
                    Files.deleteIfExists(video.toPath());
                    Files.deleteIfExists(audio.toPath());
                } else target=video;
            }
            checkpoint();
            progress("正在检查视频",0,0);
            Mux.verify(target,split,hls,this);
            space(target.length());
            return History.publish(app,target,media,this);
        } catch (History.NameConflict e) { readyFile=target; throw e; }
        finally { if (readyFile==null) clearFiles(app); }
    }
}
