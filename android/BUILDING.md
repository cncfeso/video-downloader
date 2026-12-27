# 构建 Android 版

本目录使用 Java、Android SDK 和一个本地媒体封装库。构建流程独立于 Electron、pnpm 和桌面端 Python 解析引擎。

## 环境

- JDK 17、Python 3.12、Bash、GNU Make、tar、xz、curl。
- Android SDK Platform 36 和 Build Tools 36.0.0。需要安装及调试时再装 Platform Tools。
- Android NDK r29（29.0.14206865）。使用不含空格的工程和工具路径。Windows 可用 Git Bash 和 NDK 自带的 Make。
- 将 `JAVA_HOME` 指向 JDK，`ANDROID_HOME` 指向 SDK，`ANDROID_NDK_HOME` 指向 NDK。使用 Android 开发工具前请查阅 [Android SDK 说明](https://developer.android.com/studio) 和 [NDK 工具链文档](https://developer.android.com/ndk/guides/other_build_systems)。

## 开发安装包

从仓库根目录或发布的对应源码解压目录执行下列命令。

```bash
cd android
bash native/build.sh
python build.py
adb install -r out/VideoDownloader-1.0.1-android-local.apk
```

`native/build.sh` 默认构建 arm64-v8a、armeabi-v7a、x86_64 和 x86，也可以在开发时只构建所需架构，例如 `bash native/build.sh arm64-v8a`。它使用 FFmpeg 8.1.4，仅读取本地媒体文件，重封装为 MP4。AAC 解码器用于识别流信息，写入时直接复制原始压缩数据。m3u8 的解析和下载由 Java 端完成。重封装时区分 MPEG-TS 和分片 MP4，按输入格式处理音频帧。保存之前由 Java 端检查容器结构、轨道和时间范围。

脚本优先使用对应源码包中的 `android/vendor/ffmpeg-8.1.4.tar.xz`。从 Git 仓库构建且没有本地归档时，脚本从 [FFmpeg 官网](https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz) 获取同一份源代码并验证 SHA-256。可以设置 `MEDIA_BUILD_DIR` 指定缓存目录，默认使用 `android/out/native`。切换 NDK 或修改 FFmpeg 配置时请使用新的空缓存目录。修改或替换 FFmpeg 后，可使用同一构建脚本重新链接，修改归档时应相应更新脚本内的校验值。

`build.py` 调用 AAPT2、javac、D8、zipalign 和 apksigner。默认开发签名生成在 `out/development.p12`，只适合本机调试。自行签名的开发版不能直接覆盖发布版。

## 发布安装包

在本地安全配置中设置下列环境变量，不要将私钥或口令提交到仓库。

| 环境变量 | 内容 |
| --- | --- |
| `ANDROID_KEYSTORE` | 自己的 PKCS12 签名库路径 |
| `ANDROID_KEY_ALIAS` | 密钥别名 |
| `ANDROID_KEY_PASSWORD` | 密钥和签名库共用的口令 |

```bash
bash native/build.sh
python build.py --release
apksigner verify --verbose --print-certs out/VideoDownloader-1.0.1-android.apk
```

发布版要求四种架构的库齐全。签名校验参见 [apksigner 文档](https://developer.android.com/tools/apksigner)。签名私钥和本机数据均不包含在源码包中。应用源码适用仓库的 [AGPL-3.0-only](../LICENSE)，FFmpeg 和其他第三方内容见 [NOTICE.md](NOTICE.md)。
