package io.github.cncfeso.videodownloader;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.provider.MediaStore;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;

/** History never contains a share URL, CDN URL, referrer or cookie. */
final class History {
    private static final String HISTORY = "recent";
    private static final int LIMIT = 80;

    static final class Saved {
        final String name, site;
        final long bytes, time;
        final Uri uri;
        Saved(String name, String site, long bytes, long time, Uri uri) {
            this.name=name; this.site=site; this.bytes=bytes; this.time=time; this.uri=uri;
        }

        JSONObject json() throws JSONException {
            return new JSONObject().put("name",name).put("site",site).put("size",bytes).put("time",time).put("uri",uri.toString());
        }

        static Saved from(JSONObject o) throws JSONException {
            Uri uri=Uri.parse(o.getString("uri"));
            if (!ownMediaUri(uri)) throw new JSONException("invalid media URI");
            return new Saved(o.getString("name"),o.getString("site"),o.getLong("size"),o.getLong("time"),uri);
        }
    }

    static boolean ownMediaUri(Uri uri) {
        return uri!=null && "content".equals(uri.getScheme()) && "media".equals(uri.getAuthority())
                && uri.getPath()!=null && uri.getPath().matches("/external(?:_primary)?/video/media/\\d+");
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("local",Context.MODE_PRIVATE);
    }

    static synchronized List<Saved> list(Context c) {
        List<Saved> result = new ArrayList<>();
        try {
            JSONArray array=new JSONArray(prefs(c).getString(HISTORY,"[]"));
            for (int i=0;i<Math.min(array.length(),LIMIT);i++) {
                try { result.add(Saved.from(array.getJSONObject(i))); } catch (JSONException ignored) {}
            }
        } catch (JSONException ignored) {}
        return result;
    }

    static synchronized void clear(Context c) { prefs(c).edit().remove(HISTORY).apply(); }

    private static synchronized void add(Context c, Saved saved) {
        try {
            JSONArray array=new JSONArray().put(saved.json());
            for (Saved s : list(c)) {
                if (!s.uri.equals(saved.uri) && array.length()<LIMIT) array.put(s.json());
            }
            prefs(c).edit().putString(HISTORY,array.toString()).remove("pending").commit();
        } catch (JSONException ignored) {}
    }

    static void cleanup(Context c) {
        String value=prefs(c).getString("pending","");
        if (value.isEmpty()) return;
        Uri uri=Uri.parse(value);
        if (!ownMediaUri(uri)) return;
        ContentResolver resolver=c.getContentResolver();
        try (Cursor cursor=resolver.query(uri,new String[]{MediaStore.Video.Media.IS_PENDING,MediaStore.Video.Media.OWNER_PACKAGE_NAME},null,null,null)) {
            if (cursor!=null && cursor.moveToFirst() && cursor.getInt(0)==1 && c.getPackageName().equals(cursor.getString(1)))
                resolver.delete(uri,null,null);
            prefs(c).edit().remove("pending").apply();
        } catch (RuntimeException ignored) {}
    }

    private static String name(ContentResolver resolver, Uri uri, String fallback) {
        try (Cursor cursor=resolver.query(uri,new String[]{MediaStore.Video.Media.DISPLAY_NAME},null,null,null)) {
            if (cursor!=null && cursor.moveToFirst() && cursor.getString(0)!=null) return cursor.getString(0);
        } catch (RuntimeException ignored) {}
        return fallback;
    }

    static Saved publish(Context context, File file, Media media, Transfer job) throws Exception {
        ContentResolver resolver=context.getContentResolver();
        String name=Media.filename(media.title)+".mp4";
        ContentValues values=new ContentValues();
        values.put(MediaStore.Video.Media.DISPLAY_NAME,name);
        values.put(MediaStore.Video.Media.RELATIVE_PATH,Media.DESTINATION+"/");
        values.put(MediaStore.Video.Media.MIME_TYPE,"video/mp4");
        values.put(MediaStore.Video.Media.IS_PENDING,1);
        long now=System.currentTimeMillis();
        values.put(MediaStore.Video.Media.DATE_TAKEN,now);
        Uri collection=MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        Uri uri=resolver.insert(collection,values);
        if (uri==null) throw new Media.Problem("无法创建相册文件，请检查可用空间。");
        boolean published=false;
        try {
            prefs(context).edit().putString("pending",uri.toString()).commit();
            try (FileInputStream input=new FileInputStream(file); OutputStream output=resolver.openOutputStream(uri,"w")) {
                if (output==null) throw new IOException("no output");
                byte[] bytes=new byte[128*1024];
                int n; long written=0;
                while ((n=input.read(bytes))!=-1) {
                    job.checkpoint();
                    output.write(bytes,0,n);
                    written+=n;
                    job.progress("正在保存到相册",written,file.length());
                }
                output.flush();
                if (written!=file.length()) throw new Media.Problem("未能完整写入视频。");
            }
            job.checkpoint();
            values.clear();
            values.put(MediaStore.Video.Media.IS_PENDING,0);
            if (resolver.update(uri,values,null,null)!=1) throw new Media.Problem("无法完成相册保存。");
            published=true;
            Saved saved=new Saved(name(resolver,uri,name),media.site,file.length(),now,uri);
            add(context,saved);
            return saved;
        } finally {
            if (!published) {
                try { resolver.delete(uri,null,null); prefs(context).edit().remove("pending").apply(); }
                catch (RuntimeException ignored) {}
            }
        }
    }
}
