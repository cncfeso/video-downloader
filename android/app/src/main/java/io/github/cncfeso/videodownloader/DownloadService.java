package io.github.cncfeso.videodownloader;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import android.os.SystemClock;

public final class DownloadService extends Service {
    private static final String CHANNEL="downloads";
    private static final int ID=10;
    private Transfer task;
    private NotificationManager nm;
    private long lastNotification;

    @Override public void onCreate() {
        super.onCreate();
        nm=getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL,"视频下载",NotificationManager.IMPORTANCE_LOW));
    }

    private Notification notification(String title, String body, boolean running) {
        Intent intent=new Intent(this,MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent open=PendingIntent.getActivity(this,1,intent,PendingIntent.FLAG_IMMUTABLE|PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder b=new Notification.Builder(this,CHANNEL)
                .setSmallIcon(R.drawable.ic_download)
                .setColor(0xff125b46).setContentTitle(title).setContentText(body)
                .setContentIntent(open).setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setShowWhen(!running).setAutoCancel(!running).setOngoing(running);
        if (running && task!=null) {
            int pc=task.percent();
            b.setProgress(100,Math.max(pc,0),pc<0 && !task.paused && !task.cancelled);
        }
        return b.build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        if (task!=null) return START_NOT_STICKY;
        task=Session.instance.transfer;
        if (task==null) { stopSelf(); return START_NOT_STICKY; }
        final Transfer work=task;
        try {
            nm.cancel(ID+1);
            startForeground(ID,notification("正在下载",work.media.title,true),ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } catch (RuntimeException e) {
            Session.instance.finish(work,null,"无法启动下载服务，请在前台重新尝试。");
            task=null; stopSelf(); return START_NOT_STICKY;
        }
        work.changed=() -> Session.main.post(() -> {
            if (task!=work) return;
            Session.instance.update();
            long now=SystemClock.elapsedRealtime();
            if (now-lastNotification>=900 || work.paused || work.cancelled) {
                lastNotification=now;
                try { nm.notify(ID,notification(work.description(),work.media.title,true)); }
                catch (RuntimeException ignored) {}
            }
        });
        Session.storage.execute(() -> {
            try {
                History.Saved file=work.execute();
                Session.main.post(() -> complete(work,file,""));
            } catch (Exception e) {
                String message=Media.safeMessage(e);
                Session.main.post(() -> complete(work,null,message));
            }
        });
        return START_NOT_STICKY;
    }

    private void complete(Transfer work, History.Saved saved, String error) {
        if (task!=work) return;
        work.changed=null;
        task=null;
        stopForeground(STOP_FOREGROUND_REMOVE);
        Session.instance.finish(work,saved,error);
        if (saved!=null || !work.cancelled) {
            try { nm.notify(ID+1,notification(saved==null ? "下载未完成" : "已保存到相册",
                    saved==null ? error : saved.name,false)); } catch (RuntimeException ignored) {}
        }
        stopSelf();
    }

    @Override public void onTimeout(int startId, int fgsType) {
        if (task!=null) task.cancel();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onDestroy() {
        if (task!=null) task.cancel();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
