package io.github.cncfeso.media;

/** File-only FFmpeg binding used by the Android download worker. */
public final class NativeMux {
    private NativeMux() {}
    static { System.loadLibrary("videomux"); }
    public static native int remux(String video, String audio, String output, Object task,
            boolean transportStream) throws java.io.IOException;
}
