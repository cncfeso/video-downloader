package io.github.cncfeso.videodownloader;

import android.content.Context;
import android.os.SystemClock;
import java.io.File;
import java.io.InterruptedIOException;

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

    Transfer(Context c, Media media, Media.Variant format) {
        app=c.getApplicationContext();
        this.media=media;
        this.format=format;
        dir=new File(app.getCacheDir(),"current-transfer");
    }

    static void clearFiles(Context c) {
        File dir=new File(c.getCacheDir(),"current-transfer");
        // Only our private per-operation files. Do not descend into subdirectories.
        File[] files=dir.listFiles();
        if (files!=null) for (File file : files) if (file.isFile()) file.delete();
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
        File target=null;
        try {
            checkpoint();
            target=Core.transfer(this,dir);
            checkpoint();
            return History.publish(app,target,media,this);
        } catch (History.NameConflict e) { readyFile=target; throw e; }
        finally { if (readyFile==null) clearFiles(app); }
    }
}
