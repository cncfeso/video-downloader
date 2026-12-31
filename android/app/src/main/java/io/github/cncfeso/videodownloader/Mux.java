package io.github.cncfeso.videodownloader;

import android.media.MediaExtractor;
import android.media.MediaFormat;
import java.io.File;
import java.io.IOException;
import java.io.InterruptedIOException;

/** Remux original streams locally and verify the result with the Android media framework. */
final class Mux {
    private static int track(MediaExtractor ex, String type) {
        for (int i=0; i<ex.getTrackCount(); i++) {
            String mime = ex.getTrackFormat(i).getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith(type)) return i;
        }
        return -1;
    }

    private static Media.Problem incomplete() {
        return new Media.Problem("视频数据不完整，已停止保存。请重新解析或更换清晰度。");
    }

    static void verify(File file, boolean requireAudio, double seconds, int rounded, Transfer job) throws IOException {
        MediaExtractor extractor = new MediaExtractor();
        try {
            extractor.setDataSource(file.getAbsolutePath());
            int video = track(extractor,"video/"), audio=track(extractor,"audio/");
            if (video<0 || (requireAudio && audio<0)) throw new Media.Problem("文件缺少视频或音频轨道，已停止保存。");
            extractor.selectTrack(video);
            if (audio>=0) extractor.selectTrack(audio);
            long endVideo=-1, endAudio=-1;
            int samples=0;
            while (extractor.getSampleTrackIndex()>=0) {
                if ((samples++ & 63)==0) job.checkpoint();
                if (extractor.getSampleSize()<=0) throw incomplete();
                if ((extractor.getSampleFlags() & MediaExtractor.SAMPLE_FLAG_ENCRYPTED)!=0)
                    throw new Media.Problem("暂不支持加密视频。");
                long pts=extractor.getSampleTime();
                if (extractor.getSampleTrackIndex()==video) endVideo=Math.max(endVideo,pts);
                else endAudio=Math.max(endAudio,pts);
                if (!extractor.advance()) break;
            }
            if (endVideo<0 || (audio>=0 && endAudio<0)) throw incomplete();
            MediaFormat vf=extractor.getTrackFormat(video);
            long duration=vf.getLong(MediaFormat.KEY_DURATION,0L);
            int fps=vf.getInteger(MediaFormat.KEY_FRAME_RATE,0);
            long tolerance=fps>0 ? Math.max(500000L,2000000L/fps) : 1000000L;
            if (endVideo+tolerance<duration) throw incomplete();
            if (audio>=0 && endAudio+1000000L<extractor.getTrackFormat(audio).getLong(MediaFormat.KEY_DURATION,0L))
                throw incomplete();
            if (seconds>0) {
                // Integer EXTINF durations can be rounded. Prefer the video timeline to file size.
                double slack=tolerance/1000000d+rounded*0.5;
                if (endVideo/1000000d+slack<seconds) throw incomplete();
            }
        } catch (Media.Problem | InterruptedIOException e) { throw e; }
        catch (IOException | RuntimeException e) { throw new Media.Problem("手机无法识别视频格式，请尝试其他清晰度。"); }
        finally { extractor.release(); }
    }

    static void combine(File video, File audio, File target, Transfer job, boolean transportStream) throws IOException {
        try {
            int code=io.github.cncfeso.media.NativeMux.remux(video.getAbsolutePath(),
                    audio==null ? null : audio.getAbsolutePath(),target.getAbsolutePath(),job,transportStream);
            if (code!=0) throw new Media.Problem("音视频合并失败，请检查视频完整性或更换清晰度。");
        } catch (LinkageError e) {
            throw new Media.Problem("当前设备无法加载合并组件，请重新安装完整 APK。");
        }
    }
}
