package io.github.cncfeso.videodownloader;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.text.TextUtils;
import android.util.Size;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.text.SimpleDateFormat;
import java.util.Date;
import android.os.CancellationSignal;
import java.util.Locale;

class Ui {
    static final int FILL=ViewGroup.LayoutParams.MATCH_PARENT, WRAP=ViewGroup.LayoutParams.WRAP_CONTENT;
    final Activity a;
    final boolean dark;
    final int paper, ink, sub, primary, onPrimary, surface, outline, pale, warning, iconBg;
    Ui(Activity a) {
        this.a=a;
        dark=(a.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)==Configuration.UI_MODE_NIGHT_YES;
        paper=a.getColor(R.color.paper);
        ink=dark ? 0xffedf5ee : 0xff172923;
        sub=dark ? 0xffb4c8bd : 0xff53675e;
        primary=a.getColor(R.color.accent);
        onPrimary=dark ? 0xff0a382c : Color.WHITE;
        surface=dark ? 0xff1c2b26 : 0xffffffff;
        outline=dark ? 0xff384c43 : 0xffd7e0d6;
        pale=dark ? 0xff253e34 : 0xffe3eee6;
        warning=dark ? 0xffffb399 : 0xff973c25;
        iconBg=dark ? 0xff263732 : 0xfffbfcf9;
    }

    int dp(float n) { return Math.round(n*a.getResources().getDisplayMetrics().density); }
    void pad(View v, int h, int t, int b) { v.setPadding(dp(h),dp(t),dp(h),dp(b)); }
    GradientDrawable box(int color, int radius, int border) {
        GradientDrawable d=new GradientDrawable();
        d.setColor(color); d.setCornerRadius(dp(radius));
        if (border!=0) d.setStroke(Math.max(1,dp(.8f)),border);
        return d;
    }
    Drawable tap(int bg, int radius, int border) {
        return new RippleDrawable(ColorStateList.valueOf(dark?0x38ffffff:0x20125b46),
                box(bg,radius,border),box(Color.WHITE,radius,0));
    }

    LinearLayout column() { LinearLayout v=new LinearLayout(a); v.setOrientation(LinearLayout.VERTICAL); return v; }
    LinearLayout row() { LinearLayout v=new LinearLayout(a); v.setGravity(Gravity.CENTER_VERTICAL); return v; }
    static <T extends View> T add(LinearLayout parent,T v,int width,int height) {
        parent.addView(v,new LinearLayout.LayoutParams(width,height));
        return v;
    }
    static <T extends View> T block(LinearLayout parent,T v) { return add(parent,v,FILL,WRAP); }
    static <T extends View> T grow(LinearLayout parent,T v) {
        parent.addView(v,new LinearLayout.LayoutParams(0,WRAP,1));
        return v;
    }
    void gap(LinearLayout parent,int amount) {
        boolean vertical=parent.getOrientation()==LinearLayout.VERTICAL;
        View space=new View(a);
        space.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        add(parent,space,vertical ? 1 : dp(amount),vertical ? dp(amount) : 1);
    }
    TextView label(String text, int size, int color, boolean strong) {
        TextView t=new TextView(a); t.setText(text); t.setTextSize(size); t.setTextColor(color);
        if (strong) t.setTypeface(Typeface.create("sans-serif-medium",Typeface.BOLD));
        t.setIncludeFontPadding(false); t.setLineSpacing(dp(2),1f);
        return t;
    }
    TextView heading(String text) {
        TextView t=label(text,17,ink,true); t.setAccessibilityHeading(true); return t;
    }
    TextView single(String text,int size,int color,boolean strong) {
        TextView t=label(text,size,color,strong);
        t.setMaxLines(1); t.setEllipsize(TextUtils.TruncateAt.END);
        return t;
    }
    Drawable glyph(int resource,int color,int size) {
        Drawable d=a.getDrawable(resource).mutate(); d.setTint(color);
        d.setBounds(0,0,dp(size),dp(size)); return d;
    }
    ImageView image(int resource) {
        ImageView v=new ImageView(a);
        v.setImageResource(resource);
        v.setScaleType(ImageView.ScaleType.FIT_CENTER);
        v.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        return v;
    }
    ImageButton icon(int resource,String label,View.OnClickListener action) {
        ImageButton v=new ImageButton(a);
        v.setImageDrawable(glyph(resource,ink,23)); v.setContentDescription(label);
        v.setBackground(tap(Color.TRANSPARENT,24,0)); v.setOnClickListener(action);
        v.setPadding(dp(12),dp(12),dp(12),dp(12));
        v.setMinimumHeight(dp(48)); v.setMinimumWidth(dp(48));
        v.setScaleType(ImageView.ScaleType.FIT_CENTER); return v;
    }
    Button button(String name,int drawable,boolean filled,View.OnClickListener action) {
        Button b=new Button(a,null,0);
        int color=filled ? onPrimary : primary;
        b.setTextSize(16); b.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));
        b.setAllCaps(false); b.setText(name); b.setTextColor(color);
        b.setIncludeFontPadding(false); b.setGravity(Gravity.CENTER);
        b.setMinWidth(0); b.setMinimumWidth(0);
        b.setMinimumHeight(dp(52)); b.setMinHeight(dp(52));
        b.setBackground(tap(filled?primary:pale,15,0)); b.setStateListAnimator(null);
        pad(b,12,11,11);
        if (drawable!=0) {
            // A centered icon/text group without positioning a drawable at the edge of a full-width button.
            decorated(b,name,drawable,color);
        }
        b.setOnClickListener(action); return b;
    }
    void decorated(Button b,String name,int resource,int color) {
        android.text.SpannableString span=new android.text.SpannableString("\uFFFC  "+name);
        Drawable icon=glyph(resource,color,20);
        span.setSpan(new android.text.style.ImageSpan(icon,android.text.style.DynamicDrawableSpan.ALIGN_CENTER),0,1,0);
        b.setText(span);
        b.setContentDescription(name);
    }
    Button link(String text,View.OnClickListener action) {
        Button b=button(text,0,false,action);
        b.setTextSize(14); b.setBackground(tap(Color.TRANSPARENT,12,0));
        b.setMinHeight(dp(48)); b.setMinimumHeight(dp(48)); pad(b,9,8,8); return b;
    }

    void attach(View content) {
        FrameLayout frame=new FrameLayout(a);
        frame.setBackgroundColor(paper);
        frame.addView(content,new FrameLayout.LayoutParams(FILL,FILL));
        if (Build.VERSION.SDK_INT>=30) {
            a.getWindow().setDecorFitsSystemWindows(false);
            frame.setOnApplyWindowInsetsListener((v,insets) -> {
                Insets i=insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout()|WindowInsets.Type.ime());
                v.setPadding(i.left,i.top,i.right,i.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        a.setContentView(frame);
    }

    ScrollView page(LinearLayout column) {
        ScrollView scroll=new ScrollView(a);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setFillViewport(true);
        FrameLayout frame=new FrameLayout(a);
        FrameLayout.LayoutParams lp=new FrameLayout.LayoutParams(FILL,WRAP,Gravity.TOP|Gravity.CENTER_HORIZONTAL);
        frame.addView(column,lp);
        frame.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->{
            int width=Math.min(dp(600),r-l);
            if (width>0 && lp.width!=width) { lp.width=width; column.setLayoutParams(lp); }
        });
        scroll.addView(frame,new FrameLayout.LayoutParams(FILL,WRAP));
        pad(column,21,10,30);
        attach(scroll); return scroll;
    }

    LinearLayout toolbar(String title) {
        LinearLayout bar=row();
        add(bar,icon(R.drawable.ic_back,"返回",v->a.finish()),dp(48),dp(48));
        gap(bar,4); grow(bar,label(title,20,ink,true));
        return bar;
    }

    void toast(String message) { Toast.makeText(a,message,Toast.LENGTH_SHORT).show(); }
    void openLink(String address) {
        try { a.startActivity(new Intent(Intent.ACTION_VIEW,Uri.parse(address)).addCategory(Intent.CATEGORY_BROWSABLE)); }
        catch (RuntimeException e) { toast("没有可用的浏览器。"); }
    }

    void share(History.Saved item) {
        try {
            Intent intent=new Intent(Intent.ACTION_SEND).setType("video/mp4")
                    .putExtra(Intent.EXTRA_STREAM,item.uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.setClipData(ClipData.newRawUri(item.name,item.uri));
            a.startActivity(Intent.createChooser(intent,"分享视频"));
        } catch (RuntimeException e) { toast("文件已移动或无法分享。"); }
    }

    void play(History.Saved item) {
        a.startActivity(new Intent(a,PlayerActivity.class).setData(item.uri).putExtra("title",item.name));
    }

    boolean compact() {
        Configuration config=a.getResources().getConfiguration();
        return config.screenWidthDp<360 || config.fontScale>1.25f ||
                config.screenWidthDp<390 && config.fontScale>1.1f;
    }

    void removeRecord(History.Saved item, Runnable refresh) {
        new android.app.AlertDialog.Builder(a).setTitle("移除这条记录？")
            .setMessage(item.name+"\n只移除下载记录，相册文件会保留。")
            .setNegativeButton("取消",null)
            .setPositiveButton("移除记录",(d,w)->{ History.remove(a,item); refresh.run(); }).show();
    }

    // One instance per visible row. Each binding owns the provider query and thumbnail request.
    final class HistoryRow extends LinearLayout {
        final ImageView cover;
        final TextView title,meta;
        final ImageButton action;
        final Runnable refresh;
        private History.Saved item;
        private CancellationSignal signal;

        HistoryRow(Runnable refresh) {
            super(a);
            this.refresh=refresh;
            setGravity(Gravity.CENTER_VERTICAL);
            setBackground(tap(Color.TRANSPARENT,12,0)); pad(this,0,10,10);
            cover=add(this,image(R.drawable.ic_film),dp(compact()?50:74),dp(54));
            cover.setBackground(box(pale,9,0)); cover.setClipToOutline(true);
            gap(this,12);
            LinearLayout text=grow(this,column());
            title=block(text,single("",15,ink,true));
            gap(text,5);
            meta=block(text,label("",12,sub,false));
            meta.setMaxLines(2); meta.setEllipsize(TextUtils.TruncateAt.END);
            action=add(this,icon(R.drawable.ic_share,"分享",v->{}),dp(48),dp(48));
            setOnLongClickListener(v->{ removeRecord(item,refresh); return true; });
        }

        void bind(History.Saved saved) {
            cancel();
            item=saved;
            title.setText(saved.name.replaceFirst("(?i)\\.mp4$",""));
            meta.setText("正在检查文件…"); meta.setTextColor(sub);
            setOnClickListener(null); setClickable(false);
            action.setVisibility(INVISIBLE); action.setOnClickListener(null);
            cover.setImageResource(R.drawable.ic_film);
            cover.setScaleType(ImageView.ScaleType.FIT_CENTER);
            cover.setColorFilter(sub); pad(cover,12,14,14);
            if (isAttachedToWindow()) load();
        }

        @Override protected void onAttachedToWindow() {
            super.onAttachedToWindow();
            if (signal==null && item!=null) load();
        }

        @Override protected void onDetachedFromWindow() {
            cancel(); super.onDetachedFromWindow();
        }

        void cancel() {
            if (signal!=null) { signal.cancel(); signal=null; }
        }

        private void load() {
            History.Saved saved=item;
            CancellationSignal task=new CancellationSignal();
            signal=task;
            Size size=new Size(dp(92),dp(64));
            Session.thumbnails.execute(()->{
                if (task.isCanceled()) return;
                History.Availability state=History.check(a,saved,task);
                Session.main.post(()->{
                    if (signal!=task || a.isDestroyed()) return;
                    action.setVisibility(VISIBLE);
                    if (state==History.Availability.READY) {
                        String date=new SimpleDateFormat("M月d日 HH:mm",Locale.CHINA).format(new Date(saved.time));
                        meta.setText(date+"  ·  "+Media.size(saved.bytes)); meta.setTextColor(sub);
                        setOnClickListener(v->play(saved));
                        action.setImageDrawable(glyph(R.drawable.ic_share,ink,23));
                        action.setContentDescription("分享 "+saved.name);
                        action.setOnClickListener(v->share(saved));
                    } else {
                        meta.setText(History.unavailable(state)); meta.setTextColor(warning);
                        action.setImageDrawable(glyph(R.drawable.ic_close,warning,20));
                        action.setContentDescription("移除记录 "+saved.name);
                        action.setOnClickListener(v->removeRecord(saved,refresh));
                        setOnClickListener(v->removeRecord(saved,refresh));
                    }
                });
                if (task.isCanceled() || state!=History.Availability.READY) return;
                try {
                    Bitmap bitmap=a.getContentResolver().loadThumbnail(saved.uri,size,task);
                    Session.main.post(()->{
                        if (signal!=task || a.isDestroyed() || bitmap==null) return;
                        cover.setPadding(0,0,0,0); cover.clearColorFilter();
                        cover.setScaleType(ImageView.ScaleType.CENTER_CROP); cover.setImageBitmap(bitmap);
                    });
                } catch (Exception ignored) { /* Keep the film icon when no thumbnail exists. */ }
            });
        }
    }

    View emptyArtwork() {
        View art=new View(a) {
            final Paint p=new Paint(Paint.ANTI_ALIAS_FLAG);
            @Override protected void onDraw(Canvas c) {
                float scale=Math.min(getWidth()/186f,getHeight()/106f);
                c.save(); c.translate((getWidth()-186*scale)/2,0); c.scale(scale,scale);
                p.setStyle(Paint.Style.FILL); p.setColor(dark?0xff243c33:0xffdae7da);
                c.drawOval(29,87,157,99,p);
                p.setStrokeJoin(Paint.Join.ROUND); p.setStrokeCap(Paint.Cap.ROUND);
                c.save(); c.rotate(-11,86,55);
                p.setColor(dark?0xff467663:0xff98bba9);
                c.drawRoundRect(47,24,126,84,9,9,p);
                p.setColor(dark?0xff61937e:0xffc9ddcf);
                c.drawRoundRect(49,22,124,81,8,8,p); c.restore();
                c.save(); c.rotate(6,98,60);
                p.setColor(dark?0xff526f61:0xff91ae9e);
                c.drawRoundRect(61,28,142,88,10,10,p);
                p.setColor(dark?0xff21352c:0xfffdfefa);
                c.drawRoundRect(63,30,140,86,8,8,p);
                p.setColor(dark?0xff749c88:0xffb4cfbd);
                for (int i=0;i<4;i++) for (int x:new int[]{68,130})
                    c.drawRoundRect(x,36+12*i,x+5,43+12*i,1.5f,1.5f,p);
                p.setStyle(Paint.Style.STROKE); p.setStrokeWidth(4); p.setColor(0xfff9799e);
                c.drawLine(101,42,101,64,p); c.drawLine(92,55,101,64,p); c.drawLine(110,55,101,64,p);
                c.drawLine(90,72,112,72,p); c.restore();
                p.setStrokeWidth(2.5f); p.setColor(dark?0xff7fbc9d:0xff73a088);
                c.drawLine(31,38,31,48,p); c.drawLine(26,43,36,43,p);
                c.drawLine(145,13,145,23,p); c.drawLine(140,18,150,18,p);
                p.setColor(0xffeb88a2); c.drawCircle(155,62,2.7f,p);
                c.restore();
            }
        };
        art.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        return art;
    }
}
