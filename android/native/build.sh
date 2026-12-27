#!/usr/bin/env bash
# Build a local-file-only remuxer. Run from a directory with no spaces in its path.
set -euo pipefail
export LC_ALL=C
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
version=8.1.4
archive=ffmpeg-$version.tar.xz
expected=8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac
work="${MEDIA_BUILD_DIR:-$root/out/native}"
mkdir -p "$work"
work=$(cd "$work" && pwd)
ndk="${ANDROID_NDK_HOME:?Set ANDROID_NDK_HOME to Android NDK r29}"
case "$(uname -s)" in
  Linux*) host=linux-x86_64;;
  Darwin*) host=darwin-x86_64;;
  MINGW*|MSYS*) host=windows-x86_64; ndk=$(cygpath -u "$ndk");;
  *) echo "Unsupported host"; exit 1;;
esac
export PATH="$ndk/toolchains/llvm/prebuilt/$host/bin:$PATH:$ndk/prebuilt/$host/bin"
if [ ! -e "$work/$archive" ]; then
  if [ -f "$root/vendor/$archive" ]; then
    cp "$root/vendor/$archive" "$work/$archive"
  else
    curl -fsSL --retry 3 "https://ffmpeg.org/releases/$archive" -o "$work/$archive"
  fi
fi
if command -v sha256sum >/dev/null; then
  actual=$(sha256sum "$work/$archive" | cut -d' ' -f1)
else
  actual=$(shasum -a 256 "$work/$archive" | cut -d' ' -f1)
fi
[ "$actual" = "$expected" ] || { echo "Wrong FFmpeg source checksum"; exit 1; }
if [ "$#" = 0 ]; then set -- arm64-v8a armeabi-v7a x86_64 x86; fi
for abi in "$@"; do
  case "$abi" in
    arm64-v8a) arch=aarch64; triple=aarch64-linux-android29;;
    armeabi-v7a) arch=arm; triple=armv7a-linux-androideabi29;;
    x86_64) arch=x86_64; triple=x86_64-linux-android29;;
    x86) arch=x86; triple=i686-linux-android29;;
    *) exit 2;;
  esac
  build="$work/$abi"
  mkdir -p "$build" "$root/out/lib/$abi"
  if [ ! -f "$build/configure" ]; then
    tar -xJf "$work/$archive" -C "$build" --strip-components=1
  fi
  cd "$build"
  if [ ! -f ffbuild/config.mak ] || ! grep -q '^CONFIG_AAC_DECODER=yes' ffbuild/config.mak; then
    sh ./configure --arch="$arch" --target-os=android --enable-cross-compile \
      --cc="clang --target=$triple" --cxx="clang++ --target=$triple" --ld="clang --target=$triple" \
      --host-cc="clang --target=$triple" \
      --ar=llvm-ar --nm=llvm-nm --ranlib=llvm-ranlib --strip=llvm-strip \
      --disable-all --disable-autodetect --disable-network --disable-programs --disable-doc \
      --disable-debug --disable-asm --disable-shared --disable-symver --enable-static --enable-small --enable-pic \
      --enable-avformat --enable-avcodec --enable-avutil --enable-protocol=file \
      --enable-demuxer=mov,mpegts --enable-muxer=mp4 --enable-parser=h264,hevc,aac,aac_latm \
      --enable-decoder=aac --enable-bsf=aac_adtstoasc,extract_extradata \
      --extra-cflags="-fvisibility=hidden -ffunction-sections -fdata-sections"
  fi
  make -j"${JOBS:-4}" libavformat/libavformat.a libavcodec/libavcodec.a libavutil/libavutil.a
  clang --target="$triple" -I. -O2 -fPIC -fvisibility=hidden -shared "$here/remux.c" \
    -Wl,--gc-sections -Wl,--exclude-libs,ALL -Wl,-z,defs -Wl,-z,relro,-z,now \
    -Wl,-z,max-page-size=16384 -Wl,-soname,libvideomux.so \
    -Wl,--start-group libavformat/libavformat.a libavcodec/libavcodec.a libavutil/libavutil.a \
    -Wl,--end-group -lm -ldl -latomic -o "$root/out/lib/$abi/libvideomux.so"
  llvm-strip --strip-unneeded "$root/out/lib/$abi/libvideomux.so"
  echo "Ready: $abi"
done
