package io.github.cncfeso.videodownloader;

import android.app.Activity;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceError;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;
import static io.github.cncfeso.videodownloader.Ui.*;

/** Optional login in the app's own WebView. No JS interface or data import. */
public final class LoginActivity extends Activity {
    private WebView web;
    private Ui u;
    private String[] domains;
    private TextView domain;
    private String home;

    @Override protected void onCreate(Bundle bundle) {
        super.onCreate(bundle);
        u=new Ui(this);
        String site=getIntent().getStringExtra("site");
        if (site==null) { finish(); return; }
        switch(site) {
            case Media.BILI: home="https://passport.bilibili.com/login"; domains=new String[]{"bilibili.com","geetest.com"}; break;
            case Media.XHS: home="https://www.xiaohongshu.com/explore"; domains=new String[]{"xiaohongshu.com"}; break;
            case Media.DY: home="https://www.douyin.com/"; domains=new String[]{"douyin.com","iesdouyin.com","douyincdn.com"}; break;
            case Media.WX: home="https://yuanbao.tencent.com/"; domains=new String[]{"yuanbao.tencent.com","open.weixin.qq.com","login.weixin.qq.com","graph.qq.com","ptlogin2.qq.com","xui.ptlogin2.qq.com"}; break;
            default: finish(); return;
        }
        LinearLayout page=u.column();
        LinearLayout bar=block(page,u.toolbar(Media.WX.equals(site)?"腾讯元宝":site));
        boolean retry=!Session.instance.text.trim().isEmpty();
        add(bar,u.link(retry?"返回解析":"完成",v->{
            CookieManager.getInstance().flush();
            setResult(RESULT_OK); finish();
        }),WRAP,WRAP);
        domain=block(page,u.single(Uri.parse(home).getHost(),13,u.sub,false));
        u.pad(domain,16,3,10);
        try { web=new WebView(this); }
        catch (RuntimeException e) { u.toast("未找到可用的系统 WebView。"); finish(); return; }
        page.addView(web,new LinearLayout.LayoutParams(FILL,0,1));
        u.attach(page);
        WebSettings config=web.getSettings();
        config.setJavaScriptEnabled(true);
        config.setDomStorageEnabled(true);
        config.setAllowFileAccess(false);
        config.setAllowContentAccess(false);
        config.setGeolocationEnabled(false);
        config.setJavaScriptCanOpenWindowsAutomatically(false);
        config.setSupportMultipleWindows(true);
        config.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        config.setSafeBrowsingEnabled(true);
        config.setMediaPlaybackRequiresUserGesture(true);
        config.setUserAgentString(Media.WEB);
        config.setUseWideViewPort(true);
        config.setLoadWithOverviewMode(true);
        config.setBuiltInZoomControls(true);
        config.setDisplayZoomControls(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web,false);
        web.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView view,WebResourceRequest request) {
                Uri dest=request.getUrl();
                if (!request.isForMainFrame()) return !"https".equalsIgnoreCase(dest.getScheme());
                boolean deny=!valid(dest.toString());
                if (deny) u.toast("仅可在当前平台的登录页面内操作。");
                return deny;
            }
            @Override public void onPageStarted(WebView view,String url,Bitmap icon) {
                if (!valid(url)) { view.stopLoading(); domain.setText("已停止跨站跳转"); return; }
                domain.setText(Uri.parse(url).getHost());
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError error) {
                if (req.isForMainFrame()) domain.setText("登录页加载失败，轻点此处重试");
            }
        });
        domain.setOnClickListener(v->web.loadUrl(home));
        web.loadUrl(home);
    }

    private boolean valid(String url) {
        try { return Net.host(Net.check(url).getHost(),domains); }
        catch (Media.Problem e) { return false; }
    }

    @Override protected void onPause() {
        if (web!=null) { web.onPause(); CookieManager.getInstance().flush(); }
        super.onPause();
    }
    @Override protected void onResume() { super.onResume(); if (web!=null) web.onResume(); }
    @Override protected void onDestroy() {
        if (web!=null) {
            web.stopLoading();
            if (web.getParent() instanceof ViewGroup) ((ViewGroup)web.getParent()).removeView(web);
            web.setWebViewClient(new WebViewClient()); web.destroy(); web=null;
        }
        super.onDestroy();
    }
}
