/*
 * Android local-file remuxing. No network access or transcoding.
 * The caller provides files in the app's private staging directory.
 */
#include <jni.h>
#include <stdint.h>
#include <string.h>
#include <libavformat/avformat.h>
#include <libavcodec/packet.h>
#include <libavutil/avutil.h>
#include <libavutil/mathematics.h>

typedef struct Input {
    AVFormatContext *file;
    AVPacket *packet;
    int video, audio;
    int64_t origin;
} Input;

static int open_source(Input *src, const char *name, int ts, int want_video, int want_audio) {
    const AVInputFormat *format = av_find_input_format(ts ? "mpegts" : "mov");
    AVDictionary *opts = NULL;
    if (!format) return -1;
    av_dict_set(&opts, "protocol_whitelist", "file", 0);
    av_dict_set(&opts, "max_streams", "32", 0);
    av_dict_set(&opts, "probesize", "5242880", 0);
    av_dict_set(&opts, "analyzeduration", "5000000", 0);
    int err = avformat_open_input(&src->file, name, format, &opts);
    av_dict_free(&opts);
    if (err < 0 || avformat_find_stream_info(src->file, NULL) < 0) return -1;
    src->packet = av_packet_alloc();
    if (!src->packet) return -1;
    src->video = -1;
    src->audio = -1;
    for (unsigned int n = 0; n < src->file->nb_streams; n++) {
        AVStream *st = src->file->streams[n];
        AVCodecParameters *par = st->codecpar;
        if (st->disposition & AV_DISPOSITION_ATTACHED_PIC) continue;
        if (want_video && src->video == -1 && par->codec_type == AVMEDIA_TYPE_VIDEO &&
            (par->codec_id == AV_CODEC_ID_H264 || par->codec_id == AV_CODEC_ID_HEVC ||
             par->codec_id == AV_CODEC_ID_AV1)) src->video = (int)n;
        if (want_audio && src->audio == -1 && par->codec_type == AVMEDIA_TYPE_AUDIO &&
            par->codec_id == AV_CODEC_ID_AAC) src->audio = (int)n;
    }
    if (want_video && src->video < 0) return -1;
    if (want_audio && src->audio < 0) {
        /* A separate audio input must have sound. A muxed input may be silent. */
        if (!want_video) return -1;
        for (unsigned int i = 0; i < src->file->nb_streams; i++)
            if (src->file->streams[i]->codecpar->codec_type == AVMEDIA_TYPE_AUDIO) return -1;
    }
    src->origin = src->file->start_time == AV_NOPTS_VALUE ? 0 : src->file->start_time;
    return 0;
}

static AVStream *new_track(AVFormatContext *out, Input *input, int n) {
    if (n < 0) return NULL;
    AVStream *from = input->file->streams[n];
    AVStream *to = avformat_new_stream(out, NULL);
    if (!to || avcodec_parameters_copy(to->codecpar, from->codecpar) < 0) return NULL;
    to->time_base = from->time_base;
    to->avg_frame_rate = from->avg_frame_rate;
    to->sample_aspect_ratio = from->sample_aspect_ratio;
    to->codecpar->codec_tag = 0;
    return to;
}

/* Return 1 with a packet, 0 at EOF, or -1 for unreadable/protected samples. */
static int advance(Input *s) {
    AVPacket *p = s->packet;
    for (;;) {
        av_packet_unref(p);
        int r = av_read_frame(s->file, p);
        if (r == AVERROR_EOF) return s->file->pb && s->file->pb->error < 0 ? -1 : 0;
        if (r < 0) return -1;
        if (p->stream_index != s->video && p->stream_index != s->audio) continue;
        if (p->size <= 0 || (p->flags & AV_PKT_FLAG_CORRUPT) ||
            av_packet_get_side_data(p, AV_PKT_DATA_ENCRYPTION_INFO, NULL) != NULL) return -1;
        AVRational tb = s->file->streams[p->stream_index]->time_base;
        int64_t start = av_rescale_q(s->origin, AV_TIME_BASE_Q, tb);
        if (p->pts != AV_NOPTS_VALUE) p->pts = av_sat_sub64(p->pts, start);
        if (p->dts != AV_NOPTS_VALUE) p->dts = av_sat_sub64(p->dts, start);
        return 1;
    }
}

static int64_t decode_time(Input *src) {
    AVPacket *p = src->packet;
    int64_t time = p->dts == AV_NOPTS_VALUE ? p->pts : p->dts;
    return av_rescale_q(time, src->file->streams[p->stream_index]->time_base, AV_TIME_BASE_Q);
}

static void release_input(Input *s) {
    av_packet_free(&s->packet);
    avformat_close_input(&s->file);
}

static int run(JNIEnv *env, jobject state, jmethodID check,
               const char *picture, const char *sound, const char *destination, int ts) {
    Input v = {0}, a = {0};
    AVFormatContext *out = NULL;
    int status = -1;
    int split = sound != NULL;
    if (open_source(&v,picture,ts,1,!split) < 0) goto cleanup;
    if (split && open_source(&a,sound,0,0,1) < 0) goto cleanup;
    if (avformat_alloc_output_context2(&out,NULL,"mp4",destination) < 0 || !out) goto cleanup;
    AVStream *video = new_track(out,&v,v.video);
    AVStream *audio = split ? new_track(out,&a,a.audio) : new_track(out,&v,v.audio);
    if (!video || ((split || v.audio >= 0) && !audio)) goto cleanup;
    if (avio_open(&out->pb,destination,AVIO_FLAG_WRITE) < 0) goto cleanup;
    if (avformat_write_header(out,NULL) < 0) goto cleanup;
    int v_next = advance(&v), a_next = split ? advance(&a) : 0;
    int have_video = 0, have_audio = 0;
    unsigned int count = 0;
    while (v_next > 0 || a_next > 0) {
        if (v_next < 0 || a_next < 0) goto cleanup;
        if ((count++ & 63) == 0) {
            (*env)->CallVoidMethod(env,state,check);
            if ((*env)->ExceptionCheck(env)) goto cleanup;
        }
        Input *s = a_next <= 0 || (v_next > 0 && decode_time(&v) <= decode_time(&a)) ? &v : &a;
        AVPacket *p = s->packet;
        AVStream *source = s->file->streams[p->stream_index];
        AVStream *dest = p->stream_index == s->video ? video : audio;
        if (!dest) goto cleanup;
        if (dest == video) have_video = 1; else have_audio = 1;
        av_packet_rescale_ts(p, source->time_base, dest->time_base);
        p->stream_index = dest->index;
        p->pos = -1;
        if (av_interleaved_write_frame(out,p) < 0) goto cleanup;
        if (s == &v) v_next = advance(s);
        else a_next = advance(s);
    }
    if (v_next < 0 || a_next < 0 || !have_video || (audio && !have_audio)) goto cleanup;
    if (av_write_trailer(out) < 0 || out->pb->error < 0) goto cleanup;
    status = 0;
cleanup:
    if (out) {
        if (out->pb && avio_closep(&out->pb) < 0) status = -1;
        avformat_free_context(out);
    }
    release_input(&v);
    release_input(&a);
    return status;
}

JNIEXPORT jint JNICALL Java_io_github_cncfeso_media_NativeMux_remux(
        JNIEnv *env, jclass type, jstring video, jstring audio, jstring output, jobject task,
        jboolean transport_stream) {
    if (!video || !output || !task) return -1;
    jclass control = (*env)->GetObjectClass(env,task);
    if (!control) return -1;
    jmethodID check = (*env)->GetMethodID(env,control,"checkpoint","()V");
    if (!check) return -1;
    const char *v = (*env)->GetStringUTFChars(env,video,NULL);
    if (!v) return -1;
    const char *a = audio ? (*env)->GetStringUTFChars(env,audio,NULL) : NULL;
    if (audio && !a) { (*env)->ReleaseStringUTFChars(env,video,v); return -1; }
    const char *target = (*env)->GetStringUTFChars(env,output,NULL);
    int code = target ? run(env,task,check,v,a,target,transport_stream) : -1;
    if (target) (*env)->ReleaseStringUTFChars(env,output,target);
    if (a) (*env)->ReleaseStringUTFChars(env,audio,a);
    (*env)->ReleaseStringUTFChars(env,video,v);
    return code;
}
