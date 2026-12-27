package io.github.cncfeso.videodownloader;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.List;
import static io.github.cncfeso.videodownloader.Ui.*;

public final class HistoryActivity extends Activity {
    private Ui u;
    private LinearLayout page;

    @Override protected void onCreate(Bundle bundle) {
        super.onCreate(bundle);
        u=new Ui(this); page=u.column(); u.page(page);
    }

    @Override protected void onStart() { super.onStart(); display(); }

    private void display() {
        page.removeAllViews();
        LinearLayout bar=block(page,u.toolbar("下载记录"));
        List<History.Saved> entries=History.list(this);
        if (!entries.isEmpty()) add(bar,u.link("清空",v->clear()),WRAP,WRAP);
        u.gap(page,16);
        if (entries.isEmpty()) {
            add(page,u.emptyArtwork(),FILL,u.dp(110));
            TextView empty=block(page,u.label("还没有下载记录",16,u.sub,false));
            empty.setGravity(Gravity.CENTER);
        } else {
            block(page,u.label("保存位置  ·  "+Media.DESTINATION,13,u.sub,false));
            u.gap(page,10);
            u.history(page,entries,80);
        }
    }

    private void clear() {
        new AlertDialog.Builder(this).setTitle("清空下载记录？")
                .setMessage("只清除列表，已经存入相册的视频会保留。")
                .setNegativeButton("取消",null)
                .setPositiveButton("清空记录",(d,w)->{ History.clear(this); display(); }).show();
    }
}
