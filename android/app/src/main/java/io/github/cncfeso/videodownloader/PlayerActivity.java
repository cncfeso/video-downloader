package io.github.cncfeso.videodownloader;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.MediaController;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.VideoView;
import java.util.HashMap;
import java.util.Map;
import static io.github.cncfeso.videodownloader.Ui.*;

public final class PlayerActivity extends Activity {
    private VideoView player;
    private int position;
    private TextView status;
    private ProgressBar spinner;
    private String hint="";

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Ui u=new Ui(this);
        Uri uri=getIntent().getData();
        Map<String,String> headers=new HashMap<>();
        String title=getIntent().getStringExtra("title");
        boolean local=uri!=null;
        if (local) {
            if (!History.ownMediaUri(uri)) { finish(); return; }
        } else {
            Session s=Session.instance;
            if (s.result==null) { finish(); return; }
            Media m=s.result;
            Media.Variant variant=m.formats.get(s.selection);
            if (!variant.audio.isEmpty()) hint="分轨视频仅预览画面，保存时会合并声音。";
            title=m.title;
            uri=Uri.parse(variant.url);
            headers.put("User-Agent",m.agent);
            if (!m.ref.isEmpty()) headers.put("Referer",m.ref);
            // Never forward a signed preview referrer to another host.
            if (Media.WX.equals(m.site)) headers.put("android-allow-cross-domain-redirect","0");
        }
        LinearLayout page=u.column();
        block(page,u.toolbar(local?"播放视频":"视频预览"));
        TextView name=block(page,u.single(title,14,u.sub,false)); u.pad(name,16,3,13);
        FrameLayout screen=new FrameLayout(this); screen.setBackgroundColor(Color.BLACK);
        page.addView(screen,new LinearLayout.LayoutParams(FILL,0,1));
        player=new VideoView(this);
        screen.addView(player,new FrameLayout.LayoutParams(FILL,WRAP,Gravity.CENTER));
        spinner=new ProgressBar(this);
        screen.addView(spinner,new FrameLayout.LayoutParams(u.dp(40),u.dp(40),Gravity.CENTER));
        status=block(page,u.label(hint,14,u.sub,false)); u.pad(status,15,13,13);
        status.setGravity(Gravity.CENTER); status.setVisibility(hint.isEmpty()?View.GONE:View.VISIBLE);
        u.attach(page);
        MediaController controls=new MediaController(this); controls.setAnchorView(player);
        player.setMediaController(controls);
        if (state!=null) position=state.getInt("position");
        player.setOnPreparedListener(mp->{
            spinner.setVisibility(View.GONE);
            if (position>0) player.seekTo(position);
            if (hasWindowFocus()) player.start();
        });
        player.setOnCompletionListener(mp->controls.show(0));
        player.setOnErrorListener((mp,what,extra)->{
            spinner.setVisibility(View.GONE); status.setVisibility(View.VISIBLE);
            status.setText(local?"文件已移动、删除或当前设备无法播放。":"暂时无法预览。返回后仍可尝试保存或切换清晰度。");
            return true;
        });
        try { player.setVideoURI(uri,headers); player.start(); }
        catch (RuntimeException e) {
            spinner.setVisibility(View.GONE); status.setVisibility(View.VISIBLE);
            status.setText("暂时无法播放该视频。");
        }
    }
    @Override protected void onPause() {
        if (player!=null) { position=player.getCurrentPosition(); player.pause(); }
        super.onPause();
    }
    @Override protected void onSaveInstanceState(Bundle state) {
        state.putInt("position",position); super.onSaveInstanceState(state);
    }
    @Override protected void onDestroy() {
        if (player!=null) player.stopPlayback();
        super.onDestroy();
    }
}
