"""Build native macOS FFmpeg and ffprobe with static x264 and system libraries."""

import hashlib
import os
from pathlib import Path
import platform
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parents[1]
SOURCES = ROOT / "engine-build" / "mac-sources"
ENGINE = ROOT / "resources" / "engine"
DIST = ROOT / "resources" / "distribution"
REV = "baee400fa9ced6f5481a728138fed6e867b0ff7f"
FF = "ffmpeg-8.1.4"
X264 = f"x264-{REV}"
ARCHIVES = {
    f"{X264}.tar.gz": (
        f"https://codeload.github.com/mirror/x264/tar.gz/{REV}",
        "436a2be54d8bc0cb05dd33ecbbcb7df9c3b57362714fcdaa3a5991189a33319b",
    ),
    f"{FF}.tar.xz": (
        f"https://ffmpeg.org/releases/{FF}.tar.xz",
        "8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac",
    ),
}


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def prepare_sources(work):
    SOURCES.mkdir(parents=True, exist_ok=True)
    for name, (url, expected) in ARCHIVES.items():
        source = SOURCES / name
        if not source.exists() or digest(source) != expected:
            local = ROOT / "vendor" / "ffmpeg" / name
            partial = source.with_name(name + ".part")
            try:
                if local.is_file():
                    shutil.copyfile(local, partial)
                else:
                    subprocess.run(["/usr/bin/curl", "-fsSL", "--retry", "3",
                                    "--max-time", "180", "-o", partial, url], check=True)
                if digest(partial) != expected:
                    raise RuntimeError(f"SHA-256 mismatch: {name}")
                partial.replace(source)
            finally:
                partial.unlink(missing_ok=True)
        with tarfile.open(source) as archive:
            archive.extractall(work, filter="data")


def main():
    arch = platform.machine()
    if sys.platform != "darwin" or arch not in ("arm64", "x86_64"):
        raise SystemExit("Run with native Python 3.12 on an Apple silicon or Intel Mac.")
    if not shutil.which("pkg-config"):
        raise SystemExit("Missing pkg-config. Install pkgconf before building.")
    for directory in (ENGINE, DIST):
        directory.mkdir(parents=True, exist_ok=True)
    jobs = str(min(os.cpu_count() or 2, 8))
    deployment = os.environ.get("MACOSX_DEPLOYMENT_TARGET", "13.0")
    notes = [f"macOS {arch}, MACOSX_DEPLOYMENT_TARGET={deployment}",
             "FFmpeg and x264 are statically linked under GPL version 2 or later.",
             "Rebuild with Python 3.12, Xcode command line tools and pkg-config:",
             "python3 scripts/build-mac-ffmpeg.py",
             "Original source archives in CorrespondingSource.zip under vendor/ffmpeg/."]
    for name, (url, checksum) in ARCHIVES.items():
        notes.extend([url, f"SHA-256 {checksum}  {name}"])

    # Upstream makefiles do not support spaces in build paths.
    with tempfile.TemporaryDirectory(prefix="video-ffmpeg-", dir="/tmp") as tmp:
        work = Path(tmp)
        prepare_sources(work)
        prefix = work / "local"
        env = os.environ.copy()
        for key in ("CPATH", "LIBRARY_PATH", "CFLAGS", "CPPFLAGS", "LDFLAGS",
                    "C_INCLUDE_PATH", "CPLUS_INCLUDE_PATH", "PKG_CONFIG_PATH"):
            env.pop(key, None)
        env.update(CC="/usr/bin/clang", CXX="/usr/bin/clang++",
                   MACOSX_DEPLOYMENT_TARGET=deployment,
                   PKG_CONFIG_LIBDIR=str(prefix / "lib" / "pkgconfig"),
                   LC_ALL="C")

        def run(folder, *args, capture=False):
            command = shlex.join(args)
            print(f"[{folder}] {command}", flush=True)
            notes.append(f"[{folder}] {command}")
            return subprocess.run(args, cwd=work / folder, env=env, check=True,
                                  stdout=subprocess.PIPE if capture else None,
                                  text=True).stdout

        run(X264, "./configure", f"--prefix={prefix}", "--enable-static",
            "--disable-cli", "--disable-asm", "--disable-opencl", "--enable-pic",
            "--bit-depth=8", "--disable-bashcompletion")
        run(X264, "/usr/bin/make", "-j", jobs, "install-lib-static")
        run(X264, "pkg-config", "--static", "--cflags", "--libs", "x264")
        # Keep the native demuxers, muxers and protocols. Limit the codecs and
        # filters to the formats used for downloads, thumbnails and previews.
        run(FF, "./configure", f"--prefix={prefix}", "--cc=/usr/bin/clang",
            "--enable-static", "--disable-shared", "--disable-autodetect",
            "--disable-debug", "--disable-doc", "--disable-ffplay",
            "--enable-gpl", "--enable-libx264", "--pkg-config-flags=--static",
            "--enable-securetransport", "--enable-zlib", "--disable-asm",
            "--disable-devices", "--enable-indev=lavfi", "--disable-hwaccels",
            "--disable-encoders", "--enable-encoder=libx264,aac,pcm_s16le,flac,"
            "mjpeg,png,movtext,srt,webvtt,ass,rawvideo,wrapped_avframe",
            "--disable-decoders", "--enable-decoder=h264,hevc,vp8,vp9,av1,mpeg4,"
            "mpeg1video,mpeg2video,flv,png,mjpeg,gif,webp,rawvideo,wrapped_avframe,"
            "aac,aac_latm,alac,mp3,mp3float,opus,vorbis,flac,ac3,eac3,pcm_s16le,"
            "pcm_f32le,ass,subrip,movtext,webvtt,text",
            "--disable-filters", "--enable-filter=scale,format,aresample,aformat,"
            "color,sine,testsrc,testsrc2,anullsrc,fps,trim,atrim,setpts,asetpts,"
            "concat,volume,channelsplit,pan,amix,thumbnail,setsar,rotate")
        run(FF, "/usr/bin/make", "-j", jobs, "ffmpeg", "ffprobe")
        for tool in ("ffmpeg", "ffprobe"):
            executable = work / FF / tool
            run(FF, "/usr/bin/lipo", str(executable), "-verify_arch", arch)
            libraries = run(FF, "/usr/bin/otool", "-L", str(executable), capture=True)
            for entry in libraries.splitlines()[1:]:
                if not entry.strip().startswith(("/usr/lib/", "/System/Library/")):
                    raise RuntimeError(f"{tool} depends on a non-system library: {entry}")
            notes.append(libraries)
            version = run(FF, f"./{tool}", "-version", capture=True)
            if "--enable-nonfree" in version or "--enable-libx264" not in version:
                raise RuntimeError(f"Unexpected build configuration: {version}")
            notes.append(version)
        run(FF, "./ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=128x72",
            "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1",
            "-vf", "scale=-2:min(720\\,ih)", "-c:v", "libx264", "-preset", "ultrafast",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", "test.mp4")
        codecs = run(FF, "./ffprobe", "-v", "error", "-show_entries", "stream=codec_name",
                     "-of", "csv=p=0", "test.mp4", capture=True)
        if not {"aac", "h264"}.issubset(codecs.splitlines()):
            raise RuntimeError(f"Preview encoding failed: {codecs}")
        for tool in ("ffmpeg", "ffprobe"):
            shutil.copy(work / FF / tool, ENGINE / tool)
            (ENGINE / tool).chmod(0o755)
        (DIST / "FFmpeg-build.txt").write_text("\n".join(notes) + "\n", encoding="utf-8")
        shutil.copyfile(work / FF / "COPYING.GPLv2", DIST / "FFmpeg-LICENSE.txt")


if __name__ == "__main__":
    main()
