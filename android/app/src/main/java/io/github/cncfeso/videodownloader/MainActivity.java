package io.github.cncfeso.videodownloader;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipboardManager;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.webkit.CookieManager;
import android.webkit.WebStorage;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import static io.github.cncfeso.videodownloader.Ui.*;

public final class MainActivity extends Activity {
    private final Session s=Session.instance;
    private Ui u;
    private LinearLayout inputArea, panel, recents, sites, siteLine, root, pending;
    private ScrollView scroll;
    private EditText input;
    private Button submit, clear, paste;
    private TextView progressTitle, amount;
    private ProgressBar progress;
    private Button pause, stop;
    private ImageView poster;
    private boolean internal;
    private Transfer current;
    private Media displayed;
    private int displayedSelection=-1;
    private final Runnable render=this::render;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        s.initialize(this);
        u=new Ui(this);
        root=u.column(); scroll=u.page(root);
        root.setFocusableInTouchMode(true);
        topBar();
        inputArea=block(root,u.column());
        editor();
        panel=block(root,u.column());
        pending=block(root,u.column());
        recents=block(root,u.column());
        root.requestFocus();
        if (state==null) receive(getIntent());
    }

    private void topBar() {
        LinearLayout header=block(root,u.row());
        ImageView logo=add(header,u.image(R.drawable.brand),u.dp(43),u.dp(43));
        logo.setBackground(u.box(Color.WHITE,13,u.dark?0:0xffeadde1)); u.pad(logo,7,7,7);
        u.gap(header,12);
        grow(header,u.label("视频下载器",u.compact()?18:22,u.ink,true));
        ImageButton settings=add(header,u.icon(R.drawable.ic_settings,"设置与关于",v->options()),u.dp(48),u.dp(48));
        settings.setBackground(u.tap(u.iconBg,24,u.outline));
        u.gap(root,20);
    }

    private void editor() {
        boolean large=getResources().getConfiguration().fontScale>1.4f;
        if (large) block(inputArea,u.heading("分享链接"));
        LinearLayout bar=block(inputArea,u.row());
        bar.setMinimumHeight(u.dp(48));
        if (!large) grow(bar,u.heading("分享链接"));
        else bar.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        paste=add(bar,u.link("粘贴",v->paste()),WRAP,WRAP);
        clear=add(bar,u.link("清空",v->{ replace(""); hideKeys(); render(); }),WRAP,WRAP);
        LinearLayout box=block(inputArea,u.column());
        box.setBackground(u.box(u.surface,19,u.outline)); u.pad(box,12,12,12);
        input=block(box,new EditText(this));
        input.setBackground(null);
        input.setHint("粘贴视频链接或整段分享文案");
        input.setTextColor(u.ink); input.setHintTextColor(u.sub);
        input.setTextSize(16); input.setGravity(Gravity.TOP|Gravity.START);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        input.setImeOptions(EditorInfo.IME_ACTION_GO|EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        input.setMinLines(3); input.setMaxLines(4);
        input.setLineSpacing(u.dp(3),1); input.setVerticalScrollBarEnabled(true);
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(16384)});
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        input.setSaveEnabled(false);
        u.pad(input,4,3,7);
        input.setText(s.text);
        input.setOnEditorActionListener((v,id,e)->{
            if (id==EditorInfo.IME_ACTION_GO || id==EditorInfo.IME_ACTION_DONE) { parse(); return true; }
            return false;
        });
        input.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence z,int st,int count,int after) {}
            public void onTextChanged(CharSequence z,int st,int before,int count) {}
            public void afterTextChanged(Editable value) {
                if (internal || s.transfer!=null) return;
                s.reset(); s.text=value.toString(); render();
            }
        });
        u.gap(box,10);
        submit=block(box,u.button("粘贴并解析",R.drawable.ic_paste,true,v->{
            if (s.parsing) { s.reset(); render(); }
            else if (s.text.trim().isEmpty()) paste();
            else parse();
        }));
        sites=block(inputArea,u.column());
        u.pad(sites,0,14,6);
        siteLine=block(sites,u.row());
        platform(R.drawable.ic_douyin,"抖音");
        platform(R.drawable.ic_bilibili,"哔哩哔哩");
        if (u.compact()) { u.gap(sites,8); siteLine=block(sites,u.row()); }
        platform(R.drawable.ic_xiaohongshu,"小红书");
        platform(R.drawable.ic_wechat,"视频号");
    }

    private void platform(int res,String name) {
        if (siteLine.getChildCount()>0) siteLine.addView(new View(this),new LinearLayout.LayoutParams(0,1,1));
        ImageView iv=add(siteLine,u.image(res),u.dp(18),u.dp(18));
        if (res==R.drawable.ic_xiaohongshu) iv.setScaleType(ImageView.ScaleType.FIT_CENTER);
        u.gap(siteLine,5);
        add(siteLine,u.single(name,12,u.sub,false),WRAP,WRAP);
    }

    private void replace(String value) {
        if (s.transfer!=null) return;
        s.reset();
        s.text=value;
        internal=true; input.setText(value); internal=false;
    }

    private void paste() {
        try {
            ClipboardManager c=getSystemService(ClipboardManager.class);
            ClipData clip=c.getPrimaryClip();
            CharSequence value=clip==null || clip.getItemCount()==0 ? null : clip.getItemAt(0).getText();
            if (value==null || value.toString().trim().isEmpty()) { u.toast("剪贴板中没有文字链接。"); return; }
            if (value.length()>16384) { u.toast("分享文案过长，请只复制视频链接。"); return; }
            replace(value.toString().trim()); parse();
        } catch (RuntimeException e) { u.toast("无法读取剪贴板，请长按输入框粘贴。"); }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent); setIntent(intent); receive(intent);
    }

    private void receive(Intent intent) {
        if (intent==null || !Intent.ACTION_SEND.equals(intent.getAction()) || !"text/plain".equals(intent.getType())) return;
        String text;
        try {
            CharSequence shared=intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (shared==null || shared.length()>16384) { u.toast("没有可用的分享链接。"); return; }
            text=shared.toString().trim();
        } catch (RuntimeException e) { u.toast("无法读取分享内容。"); return; }
        setIntent(new Intent(this,MainActivity.class));
        if (s.transfer!=null) {
            try {
                String url=Media.link(text);
                if (s.queued.contains(url)) { u.toast("这条分享已在待处理列表中。"); return; }
                if (s.queued.size()>=12) { u.toast("待处理分享已满，未添加这条链接。"); return; }
                s.queued.add(url);
                showPending();
                u.toast("已收到第 "+s.queued.size()+" 条分享，当前任务结束后可选择。");
            } catch (Media.Problem e) { u.toast(e.getMessage()); }
            return;
        }
        accept(text);
    }

    private void showPending() {
        pending.removeAllViews();
        if (s.queued.isEmpty()) return;
        u.gap(pending,14);
        String title="待处理分享（"+s.queued.size()+"）";
        if (s.transfer!=null || s.parsing) {
            block(pending,u.label(title,14,u.sub,false));
            return;
        }
        block(pending,u.button(title,R.drawable.ic_link,false,v->{
            java.util.ArrayList<String> links=new java.util.ArrayList<>(s.queued);
            String[] labels=new String[links.size()];
            for (int i=0;i<labels.length;i++) {
                android.net.Uri uri=android.net.Uri.parse(links.get(i));
                String name=uri.getLastPathSegment(), part=uri.getQueryParameter("p");
                labels[i]=(i+1)+"　"+uri.getHost()+"\n"+Media.clean(name,60)
                        +(part!=null && part.matches("[0-9]{1,6}") ? " · 第 "+part+" P" : "");
            }
            new AlertDialog.Builder(this).setTitle("选择一条分享")
                .setItems(labels,(d,i)->{
                    if (s.transfer==null && s.queued.remove(links.get(i))) accept(links.get(i));
                }).setNegativeButton("返回",null)
                .setNeutralButton("清空列表",(d,w)->new AlertDialog.Builder(this).setTitle("清空待处理分享？")
                    .setMessage("仅移除收到的链接，已保存的视频不会被删除。")
                    .setNegativeButton("取消",null).setPositiveButton("清空",(x,y)->{
                        s.queued.removeAll(links); showPending();
                    }).show()).show();
        }));
    }

    private void accept(String text) {
        replace(text);
        scroll.scrollTo(0,0); hideKeys(); render();
        try {
            String url=Media.link(text);
            if (!Media.DIRECT.equals(Media.site(url))) parse();
        } catch (Media.Problem e) { s.error=e.getMessage(); render(); }
    }

    private void hideKeys() {
        root.requestFocus();
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(input.getWindowToken(),0);
    }

    private void parse() {
        if (s.transfer!=null) return;
        hideKeys();
        try {
            String link=Media.link(s.text);
            String platform=Media.site(link);
            if (Media.WX.equals(platform)) {
                String share=Media.shareId(link);
                new AlertDialog.Builder(this).setTitle("使用腾讯元宝解析视频号")
                    .setMessage("这条视频号链接将提交给腾讯元宝。首次使用需要在应用内登录，其他平台的链接不会发给元宝。")
                    .setPositiveButton("同意并解析",(d,w)->s.parse(share,platform,true))
                    .setNegativeButton("取消",null).show();
                return;
            }
            s.parse(link,platform,false);
        } catch (Media.Problem e) {
            s.reset(); s.error=e.getMessage(); render();
        }
    }

    @Override protected void onStart() {
        super.onStart(); s.listener=render;
        if (!input.getText().toString().equals(s.text)) { internal=true; input.setText(s.text); internal=false; }
        loadHistory(); render();
        History.Saved last=s.saved;
        if (last!=null) Session.thumbnails.execute(()->{
            History.Availability state=History.check(getApplicationContext(),last,null);
            if (state!=History.Availability.READY) Session.main.post(()->{
                if (s.listener==render && s.saved==last && s.transfer==null) {
                    replace(""); render(); u.toast(History.unavailable(state));
                }
            });
        });
    }

    @Override protected void onStop() {
        if (s.listener==render) s.listener=null;
        super.onStop();
    }

    private void render() {
        if (isFinishing() || isDestroyed()) return;
        boolean busy=s.transfer!=null;
        if (busy && current==s.transfer && progress!=null) { progressUI(); return; }
        if (current!=null && !busy) {
            loadHistory();
            if (s.saved!=null) scroll.post(()->scroll.scrollTo(0,0));
        }
        current=s.transfer;
        showPending();
        boolean blank=s.text.trim().isEmpty();
        boolean found=s.result!=null;
        boolean showInput=!found;
        inputArea.setVisibility(showInput ? View.VISIBLE : View.GONE);
        clear.setVisibility(!blank && !s.parsing ? View.VISIBLE:View.GONE);
        paste.setVisibility(!blank && !s.parsing ? View.VISIBLE:View.GONE);
        sites.setVisibility(s.parsing ? View.GONE:View.VISIBLE);
        input.setEnabled(!s.parsing);
        u.decorated(submit,s.parsing ? "取消解析" : blank ? "粘贴并解析" : "解析链接",
                s.parsing ? R.drawable.ic_close : blank ? R.drawable.ic_paste : R.drawable.ic_link,u.onPrimary);
        recents.setVisibility(!found && !s.parsing && s.error.isEmpty() ? View.VISIBLE:View.GONE);
        if (found && displayed==s.result && displayedSelection==s.selection && !busy && s.error.isEmpty() &&
                s.saved==null && s.notice.isEmpty() && poster!=null && progress==null) {
            setPoster(); return;
        }
        panel.removeAllViews(); displayed=null; poster=null; progress=null;
        if (s.parsing) {
            u.gap(panel,28);
            LinearLayout row=block(panel,u.row()); row.setGravity(Gravity.CENTER);
            add(row,new ProgressBar(this),u.dp(24),u.dp(24)); u.gap(row,12);
            add(row,u.label("正在解析"+(Media.DIRECT.equals(s.site)?"视频":s.site)+"链接…",15,u.sub,false),WRAP,WRAP);
        } else if (found) {
            details();
        } else if (!s.error.isEmpty()) {
            u.gap(panel,18); error();
        }
    }

    private void error() {
        TextView t=block(panel,u.label(s.error,15,u.warning,false));
        t.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        if (!s.site.isEmpty() && !Media.DIRECT.equals(s.site) &&
                (s.error.contains("登录") || s.error.contains("验证") || s.error.contains("观看权限"))) {
            u.gap(panel,12);
            block(panel,u.button(Media.WX.equals(s.site)?"登录腾讯元宝":"打开"+s.site+"登录页",0,false,v->login(s.site)));
        }
    }

    private void details() {
        Media m=s.result;
        displayed=m; displayedSelection=s.selection;
        LinearLayout top=block(panel,u.compact()?u.column():u.row());
        TextView heading=u.heading(s.saved!=null?"下载完成":current!=null?"当前下载":"视频预览");
        if (u.compact()) block(top,heading); else grow(top,heading);
        if (current==null) {
            add(top,u.link(s.saved!=null?(u.compact()?"继续下载":"继续下载其他视频"):"换个链接",v->{
                replace(""); render(); scroll.smoothScrollTo(0,0);
            }),WRAP,WRAP);
        }
        u.gap(panel,6);
        Media.Variant fmt=m.formats.get(s.selection);
        int height=Math.min(u.dp(248),Math.round(Math.min(getResources().getDisplayMetrics().widthPixels-u.dp(42),u.dp(558))*9f/16));
        FrameLayout frame=add(panel,new FrameLayout(this),FILL,Math.max(u.dp(140),height));
        frame.setBackground(u.box(0xff12261e,18,0)); frame.setClipToOutline(true);
        poster=new ImageView(this);
        frame.addView(poster,new FrameLayout.LayoutParams(FILL,FILL)); setPoster();
        ImageButton play=u.icon(R.drawable.ic_play,"播放预览",v->preview());
        play.setImageDrawable(u.glyph(R.drawable.ic_play,Color.WHITE,24));
        play.setBackground(u.tap(0xb51d382e,32,0x88ffffff));
        frame.addView(play,new FrameLayout.LayoutParams(u.dp(56),u.dp(56),Gravity.CENTER));
        frame.setOnClickListener(v->preview());
        if (m.seconds>0) {
            TextView time=u.label(Media.duration(m.seconds),12,Color.WHITE,false);
            u.pad(time,7,3,3); time.setBackground(u.box(0xc015201b,6,0));
            FrameLayout.LayoutParams pos=new FrameLayout.LayoutParams(WRAP,WRAP,Gravity.BOTTOM|Gravity.END);
            pos.setMargins(0,0,u.dp(10),u.dp(10)); frame.addView(time,pos);
        }
        u.gap(panel,16);
        TextView title=block(panel,u.label(m.title,18,u.ink,true));
        title.setMaxLines(3); title.setEllipsize(TextUtils.TruncateAt.END);
        u.gap(panel,6);
        block(panel,u.single(m.site+(m.author.isEmpty()?"":"  ·  "+m.author),14,u.sub,false));
        u.gap(panel,18);
        if (s.saved!=null) {
            History.Saved done=s.saved;
            TextView ok=block(panel,u.label("已保存到相册"+(u.compact()?"":"  ·  "+Media.size(done.bytes)),15,u.primary,true));
            ok.setCompoundDrawables(u.glyph(R.drawable.ic_check,u.primary,19),null,null,null);
            ok.setCompoundDrawablePadding(u.dp(6));
            u.gap(panel,7);
            if (u.compact()) block(panel,u.label(Media.size(done.bytes),13,u.sub,false));
            block(panel,u.label(Media.DESTINATION+"/"+done.name,13,u.sub,false));
            u.gap(panel,18);
            Button share=u.button("分享",R.drawable.ic_share,false,v->u.share(done));
            Button openVideo=u.button("播放视频",R.drawable.ic_play,true,v->u.play(done));
            if (u.compact()) {
                block(panel,openVideo); u.gap(panel,10); block(panel,share);
            } else {
                LinearLayout row=block(panel,u.row());
                grow(row,share); u.gap(row,12); grow(row,openVideo);
            }
            u.gap(panel,12);
            block(panel,u.link("查看下载记录",v->history()));
            return;
        }
        if (current!=null) {
            downloadState(); return;
        }
        boolean many=m.formats.size()>1;
        LinearLayout picker=block(panel,u.row());
        picker.setBackground(many ? u.tap(u.surface,14,u.outline) : u.box(u.surface,14,u.outline));
        picker.setMinimumHeight(u.dp(58)); u.pad(picker,14,12,12);
        add(picker,u.label("清晰度",14,u.sub,false),WRAP,WRAP); u.gap(picker,12);
        TextView chosen=grow(picker,u.label(fmt.display(),14,u.ink,true)); chosen.setGravity(Gravity.END);
        if (many) {
            u.gap(picker,5);
            ImageView arrow=add(picker,u.image(R.drawable.ic_down),u.dp(18),u.dp(18)); arrow.setColorFilter(u.sub);
            picker.setOnClickListener(v->quality());
        }
        if (!s.error.isEmpty()) { u.gap(panel,12); error(); }
        if (!s.notice.isEmpty()) { u.gap(panel,12); block(panel,u.label(s.notice,14,u.sub,false)); }
        u.gap(panel,15);
        Button download=block(panel,u.button(s.canRename()?"改名并保存":s.error.isEmpty()?"保存到相册":"重试下载",R.drawable.ic_download,true,v->startDownload()));
        download.setMinimumHeight(u.dp(54));
        u.gap(panel,11);
        TextView hint=block(panel,u.label(Media.DY.equals(m.site)?"保存平台提供的版本，可能含有水印。":"保存位置  ·  "+Media.DESTINATION,13,u.sub,false));
        hint.setGravity(Gravity.CENTER);
        if (Media.BILI.equals(m.site) || !s.error.isEmpty()) {
            block(panel,u.link(Media.BILI.equals(m.site)?"登录后重新获取清晰度":"重新解析",v->{
                if (Media.BILI.equals(m.site)) login(m.site); else parse();
            }));
        }
    }

    private void setPoster() {
        if (s.result.poster!=null) {
            poster.setPadding(0,0,0,0); poster.clearColorFilter();
            poster.setScaleType(ImageView.ScaleType.CENTER_CROP);
            poster.setImageBitmap(s.result.poster);
        } else {
            poster.setImageDrawable(null);
        }
    }

    private void preview() {
        if (s.saved!=null) u.play(s.saved);
        else startActivity(new Intent(this,PlayerActivity.class));
    }

    private void quality() {
        Media m=s.result;
        String[] labels=new String[m.formats.size()];
        for (int i=0;i<labels.length;i++) labels[i]=m.formats.get(i).display();
        new AlertDialog.Builder(this).setTitle("选择清晰度").setSingleChoiceItems(labels,s.selection,(d,i)->{
            if (s.result==m && s.transfer==null && i!=s.selection) {
                s.discardReadyFile(); s.selection=i; s.error=""; s.notice=""; render();
            }
            d.dismiss();
        }).setNegativeButton("取消",null).show();
    }

    private void startDownload() {
        if (s.canRename()) {
            Media previous=s.result;
            EditText name=new EditText(this);
            name.setSingleLine(); name.setFilters(new InputFilter[]{new InputFilter.LengthFilter(54)});
            name.setText(Media.filename(previous.title)); name.selectAll();
            new AlertDialog.Builder(this).setTitle("更换文件名").setView(name)
                    .setNegativeButton("取消",null).setPositiveButton("保存到相册",(d,w)->{
                        if (s.canRename() && s.result==previous) s.download(this,Media.filename(name.getText().toString()));
                    }).show();
            return;
        }
        if (Build.VERSION.SDK_INT>=33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED
                && !getSharedPreferences("local",0).getBoolean("notificationPrompt",false)) {
            getSharedPreferences("local",0).edit().putBoolean("notificationPrompt",true).apply();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},81);
        }
        s.download(this,null);
    }

    private void downloadState() {
        progressTitle=block(panel,u.label("",16,u.primary,true));
        u.gap(panel,10);
        progress=add(panel,new ProgressBar(this,null,android.R.attr.progressBarStyleHorizontal),FILL,u.dp(10));
        progress.setMax(100);
        u.gap(panel,8);
        amount=block(panel,u.label("",13,u.sub,false));
        u.gap(panel,15);
        stop=u.button("取消下载",0,false,v->cancelDialog());
        pause=u.button("暂停",0,true,v->{ if (s.transfer!=null) s.transfer.toggle(); });
        if (u.compact()) {
            block(panel,pause); u.gap(panel,10); block(panel,stop);
        } else {
            LinearLayout buttons=block(panel,u.row());
            grow(buttons,stop); u.gap(buttons,12); grow(buttons,pause);
        }
        progressUI();
    }

    private void progressUI() {
        if (current==null) return;
        progressTitle.setText(current.description());
        progress.setIndeterminate(current.percent()<0 && !current.paused);
        if (current.percent()>=0) progress.setProgress(current.percent());
        String detail=current.format.label;
        if (current.completed>0 && !current.status.contains("片段"))
            detail=Media.size(current.completed)+(current.total>0?" / "+Media.size(current.total):"");
        amount.setText(detail);
        pause.setText(current.paused ? "继续下载" : "暂停");
        pause.setEnabled(!current.cancelled); stop.setEnabled(!current.cancelled);
    }

    private void cancelDialog() {
        Transfer task=current;
        new AlertDialog.Builder(this).setTitle("取消这次下载？").setMessage("已下载的临时数据会被清理，已保存的视频不受影响。")
                .setPositiveButton("取消下载",(d,w)->{ if (task!=null && task==s.transfer) task.cancel(); })
                .setNegativeButton("保留任务",null).show();
    }

    private void loadHistory() {
        recents.removeAllViews();
        u.gap(recents,23);
        LinearLayout heading=block(recents,u.row()); heading.setMinimumHeight(u.dp(48));
        grow(heading,u.heading("最近下载"));
        List<History.Saved> entries=History.list(this);
        if (!entries.isEmpty()) {
            add(heading,u.link("查看全部",v->history()),WRAP,WRAP);
            for (int i=0;i<Math.min(3,entries.size());i++) {
                Ui.HistoryRow row=u.new HistoryRow(this::loadHistory);
                row.bind(entries.get(i)); block(recents,row);
            }
        } else {
            u.gap(recents,14);
            add(recents,u.emptyArtwork(),FILL,u.dp(105));
            u.gap(recents,12);
            TextView t=block(recents,u.label("还没有下载记录",16,u.ink,true)); t.setGravity(Gravity.CENTER);
            u.gap(recents,7);
            TextView helper=block(recents,u.label("也可以在其他应用中点「分享」\n选择「视频下载器」接收链接",14,u.sub,false));
            helper.setGravity(Gravity.CENTER); helper.setLineSpacing(u.dp(4),1f);
        }
    }

    private void history() { startActivity(new Intent(this,HistoryActivity.class)); }

    private void login(String site) {
        Intent intent=new Intent(this,LoginActivity.class).putExtra("site",site);
        startActivityForResult(intent,76);
    }

    @Override protected void onActivityResult(int request,int result,Intent data) {
        super.onActivityResult(request,result,data);
        if (request==76 && result==RESULT_OK && s.transfer==null && !s.text.trim().isEmpty()) parse();
    }

    private void options() {
        String[] items={"下载记录","保存位置与使用说明","平台登录","清除应用内登录状态","源码与开源许可"};
        new AlertDialog.Builder(this).setTitle("视频下载器  ·  Android 1.0.1")
                .setItems(items,(d,i)->{
                    if (i==0) history();
                    if (i==1) usage();
                    if (i==2) accounts();
                    if (i==3) clearLogin();
                    if (i==4) license();
                }).setNegativeButton("关闭",null).show();
    }

    private void usage() {
        new AlertDialog.Builder(this).setTitle("保存与分享")
                .setMessage("从抖音、哔哩哔哩、小红书或微信视频号复制单条视频的分享链接，也可以直接分享给本应用。支持 HTTPS MP4 直链和部分未加密的 HLS 点播。\n\n视频保存在 "+Media.DESTINATION+"，可从系统相册或文件管理器查看。\n\n仅保存自己拥有权利或获准下载的内容。视频号链接在确认后通过腾讯元宝解析。登录、权限和平台规则会影响可用清晰度。")
                .setPositiveButton("知道了",null).setNeutralButton("使用手册",(d,w)->u.openLink(Media.SOURCE)).show();
    }

    private void accounts() {
        String[] names={Media.DY,Media.BILI,Media.XHS,"腾讯元宝（视频号）"};
        new AlertDialog.Builder(this).setTitle("选择登录平台").setItems(names,(d,i)->login(i==3?Media.WX:names[i]))
                .setNegativeButton("取消",null).show();
    }

    private void clearLogin() {
        new AlertDialog.Builder(this).setTitle("清除应用内登录状态？")
                .setMessage("会移除本应用中各平台的登录信息，不影响系统浏览器和已保存的视频。")
                .setPositiveButton("清除",(d,w)->{
                    CookieManager.getInstance().removeAllCookies(b->{
                        CookieManager.getInstance().flush(); WebStorage.getInstance().deleteAllData();
                        if (s.transfer==null) { s.reset(); render(); }
                        u.toast("已清除应用内登录状态。");
                    });
                }).setNegativeButton("取消",null).show();
    }

    private String asset(String name) {
        try (InputStream in=getAssets().open(name)) {
            java.io.ByteArrayOutputStream bytes=new java.io.ByteArrayOutputStream();
            byte[] buf=new byte[4096]; int n;
            while ((n=in.read(buf))!=-1) bytes.write(buf,0,n);
            return new String(bytes.toByteArray(),StandardCharsets.UTF_8);
        } catch (Exception ignored) { return Media.SOURCE; }
    }

    private void license() {
        new AlertDialog.Builder(this).setTitle("开源许可").setMessage(asset("NOTICE.txt")+"\n\n"+asset("LICENSE.txt")
                +"\n\n"+asset("FFmpeg-LICENSE.txt")+"\n\n"+asset("LGPL.txt"))
                .setPositiveButton("关闭",null).setNeutralButton("查看源码",(d,w)->u.openLink(Media.SOURCE)).show();
    }
}
