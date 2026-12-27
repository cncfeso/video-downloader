package io.github.cncfeso.videodownloader;

import android.media.MediaExtractor;
import android.media.MediaFormat;
import java.io.File;
import java.io.IOException;

/** Remux original streams locally and verify the result with the Android media framework. */
final class Mux {
    private static int track(MediaExtractor ex, String type) {
        for (int i=0; i<ex.getTrackCount(); i++) {
            String mime = ex.getTrackFormat(i).getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith(type)) return i;
        }
        return -1;
    }

    static void verify(File file, boolean requireAudio) throws IOException {
        MediaExtractor extractor = new MediaExtractor();
        try {
            extractor.setDataSource(file.getAbsolutePath());
            int video = track(extractor,"video/"), audio=track(extractor,"audio/");
            if (video<0 || (requireAudio && audio<0)) throw new Media.Problem("文件缺少视频或音频轨道，已停止保存。");
            extractor.selectTrack(video);
            if (extractor.getSampleSize()<=0) throw new Media.Problem("视频文件不完整，请重新下载。");
            if ((extractor.getSampleFlags() & MediaExtractor.SAMPLE_FLAG_ENCRYPTED)!=0)
                throw new Media.Problem("暂不支持加密视频。");
        } catch (Media.Problem e) { throw e; }
        catch (IOException | RuntimeException e) { throw new Media.Problem("手机无法识别视频格式，请尝试其他清晰度。"); }
        finally { extractor.release(); }
    }

    static void combine(File video, File audio, File target, Transfer job) throws IOException {
        try {
            int code=io.github.cncfeso.media.NativeMux.remux(video.getAbsolutePath(),
                    audio==null ? null : audio.getAbsolutePath(),target.getAbsolutePath(),job);
            if (code!=0) throw new Media.Problem("音视频合并失败，请检查视频完整性或更换清晰度。");
        } catch (LinkageError e) {
            throw new Media.Problem("当前设备无法加载合并组件，请重新安装完整 APK。");
        }
    }
}
