package io.github.cncfeso.videodownloader;

import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Single-task controller. State is confined to the main thread except where marked volatile. */
final class Session {
    static final Session instance=new Session();
    static final Handler main=new Handler(Looper.getMainLooper());
    static final ExecutorService background=Executors.newFixedThreadPool(3);
    static final ExecutorService storage=Executors.newSingleThreadExecutor();

    Runnable listener;
    String text="", error="", site="", queued="";
    boolean parsing, initialized;
    int selection;
    String notice="";
    Media result;
    History.Saved saved;
    Transfer transfer;
    private Net parsingNet;
    private int sequence;

    void initialize(Context context) {
        if (initialized) return;
        initialized=true;
        Context app=context.getApplicationContext();
        storage.execute(() -> {
            Transfer.clearFiles(app);
            History.cleanup(app);
        });
    }

    void update() { if (listener!=null) listener.run(); }

    void reset() {
        if (transfer!=null) return;
        if (parsingNet!=null) parsingNet.cancel();
        sequence++; parsing=false; parsingNet=null;
        result=null; saved=null; selection=0;
        error=""; notice=""; site="";
    }

    void parse(String link, String platform, boolean tencent) {
        if (transfer!=null) return;
        reset();
        site=platform; parsing=true;
        Net current=new Net();
        parsingNet=current;
        int ticket=sequence;
        update();
        background.execute(() -> {
            Resolver resolver=new Resolver(current);
            try {
                Media m=resolver.resolve(link,tencent);
                main.post(() -> {
                    if (sequence!=ticket) return;
                    parsing=false;
                    result=m;
                    update();
                });
                android.graphics.Bitmap art=null;
                try { art=resolver.poster(m); } catch (RuntimeException ignored) {}
                final android.graphics.Bitmap image=art;
                main.post(() -> {
                    if (sequence!=ticket) return;
                    parsingNet=null;
                    if (image!=null) { m.poster=image; update(); }
                });
            } catch (Exception e) {
                main.post(() -> {
                    if (sequence!=ticket) return;
                    parsing=false; parsingNet=null;
                    error=Media.safeMessage(e);
                    update();
                });
            }
        });
    }

    void download(Context c) {
        if (transfer!=null || result==null || selection<0 || selection>=result.formats.size()) return;
        saved=null; notice=""; error="";
        transfer=new Transfer(c,result,result.formats.get(selection));
        update();
        try { c.startForegroundService(new Intent(c,DownloadService.class)); }
        catch (RuntimeException e) {
            transfer=null; error="系统暂时无法启动下载，请保持应用在前台后重试。";
            update();
        }
    }

    void finish(Transfer task, History.Saved file, String message) {
        if (transfer!=task) return;
        transfer=null;
        saved=file;
        error=""; notice="";
        if (file==null) {
            if (task.cancelled) notice="下载已取消，临时文件已清理。";
            else error=message;
        }
        update();
    }
}
