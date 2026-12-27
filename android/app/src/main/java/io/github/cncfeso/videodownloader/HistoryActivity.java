package io.github.cncfeso.videodownloader;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import java.util.List;
import static io.github.cncfeso.videodownloader.Ui.*;

public final class HistoryActivity extends Activity {
    private Ui u;
    private LinearLayout page;
    private ListView list;

    @Override protected void onCreate(Bundle bundle) {
        super.onCreate(bundle);
        u=new Ui(this); page=u.column();
        FrameLayout frame=new FrameLayout(this);
        FrameLayout.LayoutParams lp=new FrameLayout.LayoutParams(FILL,FILL,Gravity.CENTER_HORIZONTAL);
        frame.addView(page,lp);
        frame.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->{
            int width=Math.min(u.dp(600),r-l);
            if (width>0 && lp.width!=width) { lp.width=width; page.setLayoutParams(lp); }
        });
        u.pad(page,21,10,0); u.attach(frame);
    }

    @Override protected void onStart() { super.onStart(); display(); }

    private void display() {
        int index=list==null ? 0 : list.getFirstVisiblePosition();
        int offset=list==null || list.getChildCount()==0 ? 0 : list.getChildAt(0).getTop();
        page.removeAllViews();
        list=null;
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
            list=add(page,new ListView(this),FILL,FILL);
            list.setDivider(null);
            list.setSelector(android.R.color.transparent);
            list.setRecyclerListener(view->((Ui.HistoryRow)view).cancel());
            list.setAdapter(new BaseAdapter() {
                public int getCount() { return entries.size(); }
                public History.Saved getItem(int i) { return entries.get(i); }
                public long getItemId(int i) { return i; }
                public View getView(int i, View recycled, ViewGroup parent) {
                    Ui.HistoryRow row=recycled instanceof Ui.HistoryRow ? (Ui.HistoryRow)recycled
                            : u.new HistoryRow(HistoryActivity.this::display);
                    row.bind(getItem(i));
                    return row;
                }
            });
            list.setSelectionFromTop(Math.min(index,entries.size()-1),offset);
        }
    }

    private void clear() {
        new AlertDialog.Builder(this).setTitle("清空下载记录？")
                .setMessage("只清除列表，已经存入相册的视频会保留。")
                .setNegativeButton("取消",null)
                .setPositiveButton("清空记录",(d,w)->{ History.clear(this); display(); }).show();
    }
}
