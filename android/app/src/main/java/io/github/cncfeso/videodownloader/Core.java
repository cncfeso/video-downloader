package io.github.cncfeso.videodownloader;

import android.webkit.CookieManager;
import java.io.File;
import java.io.IOException;
import java.io.InterruptedIOException;
import org.json.JSONObject;
import org.json.JSONException;

/**
 * The calling thread owns this adapter for one operation. Rust owns the transfer, playlist,
 * resolver and integrity decisions. Android owns TLS, WebView sessions, wakeups and media APIs.
 */
final class Core {
    static { System.loadLibrary("videocore"); }
    private final Net parsing;
    private final Transfer job;
    private Net current;
    private Net.Reply reply;
    private Core(Net parsing, Transfer job) { this.parsing=parsing; this.job=job; }
    private native String invoke(String json);

    private JSONObject run(JSONObject query) throws Media.Problem {
        try {
            JSONObject answer=new JSONObject(invoke(query.toString()));
            if (answer.has("error")) throw new Media.Problem(answer.getString("error"));
            return answer.getJSONObject("result");
        } catch (JSONException e) { throw new Media.Problem("无法读取视频引擎的结果，请重试。"); }
    }

    static String value(String operation, String input) throws Media.Problem {
        try {
            JSONObject cmd=new JSONObject().put("op",operation).put("url",input).put("text",input);
            return new Core(null,null).run(cmd).getString("value");
        } catch (JSONException e) { throw new Media.Problem("请重新复制分享链接。"); }
    }
    static Media resolve(Net net,String url,boolean tencent) throws Exception {
        JSONObject query=new JSONObject().put("op","resolve").put("url",url).put("tencent",tencent);
        return new Media(new Core(net,null).run(query));
    }
    static File transfer(Transfer job, File dir) throws Exception {
        JSONObject query=new JSONObject().put("op","transfer").put("media",job.media.source)
                .put("id",job.format.id).put("dir",dir.getAbsolutePath());
        String ready=new Core(null,job).run(query).getString("file");
        File file=new File(ready);
        if (!file.getParentFile().equals(dir) || !file.isFile()) throw new Media.Problem("视频文件已失效，请重新下载。");
        return file;
    }
    private boolean active() {
        try {
            if (job!=null) job.checkpoint();
            if (parsing!=null) parsing.ensure();
            return true;
        } catch (InterruptedIOException e) { return false; }
    }
    private boolean interrupted() {
        try { if (current!=null) current.ensure(); }
        catch (InterruptedIOException e) { return true; }
        return job!=null && job.paused;
    }
    private int read(byte[] bytes, int limit) {
        try {
            if (reply==null) return -4;
            int n=reply.input().read(bytes,0,limit);
            current.ensure();
            return n;
        } catch (IOException | RuntimeException e) {
            if (job!=null && job.cancelled) return -3;
            return interrupted() ? -2 : -4;
        }
    }
    private void close() {
        if (reply!=null) { reply.close(); reply=null; }
        if (job!=null) job.connection=null;
        current=null;
    }
    private JSONObject handle(JSONObject q) throws Exception {
        String op=q.getString("op");
        if ("close".equals(op)) { close(); return new JSONObject(); }
        if (!active()) throw new InterruptedIOException();
        switch (op) {
            case "open":
                close();
                current=parsing!=null ? parsing : new Net();
                if (job!=null) job.connection=current;
                String url=q.getString("url"),agent=q.getString("agent"),ref=q.getString("ref");
                reply=q.getBoolean("page") ? current.page(url,agent,ref) : current.stream(url,agent,ref,q.getString("range"));
                return new JSONObject().put("url",reply.url).put("code",reply.code).put("mime",reply.type)
                        .put("length",reply.length).put("validator",reply.validator())
                        .put("range",reply.connection.getHeaderField("Content-Range"));
            case "post":
                String endpoint=q.getString("url");
                boolean auth=q.getBoolean("auth");
                if (auth) {
                    if (!"https://yuanbao.tencent.com/api/weixin/get_parse_result".equals(endpoint))
                        throw new Media.Problem("平台请求无效。");
                    String cookie=CookieManager.getInstance().getCookie("https://yuanbao.tencent.com/");
                    if (cookie==null || cookie.isEmpty()) throw new Media.Problem("请先在应用内登录腾讯元宝，再解析视频号链接。");
                } else if (!endpoint.startsWith("https://channels.weixin.qq.com/finder-preview/api/feed/get_feed_info?"))
                    throw new Media.Problem("视频号请求无效。");
                return new JSONObject(parsing.post(endpoint,q.getString("ref"),q.getJSONObject("body"),auth));
            case "progress":
                job.progress(q.getString("message"),q.getLong("done"),q.getLong("total"));break;
            case "wait":
                synchronized (job) {
                    if (!job.paused && !job.cancelled) job.wait(q.getInt("seconds")*1000L);
                }
                job.checkpoint();break;
            case "space":
                long available=new File(q.getString("dir")).getUsableSpace();
                if (available>0 && available-8L*1024*1024<q.getLong("bytes"))
                    throw new Media.Problem("可用存储空间不足，请清理空间或选择较低清晰度。");
                break;
            case "combine":
                Mux.combine(new File(q.getString("video")),q.isNull("audio")?null:new File(q.getString("audio")),
                        new File(q.getString("output")),job,q.getBoolean("ts"));break;
            case "verify":
                Mux.verify(new File(q.getString("file")),q.getBoolean("audio"),q.getDouble("seconds"),q.getInt("rounded"),job);
                break;
            default: throw new Media.Problem("此设备不支持该操作。");
        }
        return new JSONObject();
    }
    private String exchange(String raw) {
        try {
            return handle(new JSONObject(raw)).toString();
        } catch (Exception e) {
            int code=e instanceof Net.HttpProblem ? ((Net.HttpProblem)e).code : 0;
            boolean retry=code>=500 || code==408 || code==416 || (e instanceof IOException
                    && !(e instanceof Media.Problem) && !(e instanceof javax.net.ssl.SSLException));
            boolean paused=job!=null && !job.cancelled && interrupted();
            if (job!=null && job.cancelled) retry=false;
            close();
            try {
                return new JSONObject().put("failure",new JSONObject().put("message",Media.safeMessage(e))
                    .put("retry",retry).put("code",paused ? "interrupted" : Integer.toString(code))).toString();
            } catch (JSONException impossible) { return "{}"; }
        }
    }
}
