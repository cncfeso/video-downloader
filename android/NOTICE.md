视频下载器 Android 2.0.0
2026-12-31

初版在 cncfeso/video-downloader 1.1.0 的基础上改写为 Android 原生应用，沿用原项目名称、图标与界面配色，重新实现分享链接解析、播放、音视频合并、保存及下载记录。原项目基于 Galaxy Downloader 0.8.0，原作者 bhwa233。应用使用 GNU AGPL v3，仅适用第 3 版。完整许可见 LICENSE.txt。

2.0.0 将链接处理、媒体解析、下载与校验迁移到共享的 Rust 库 libvideocore.so。依赖版本与许可证见 APK 的 assets/Rust-NOTICES.txt。安卓系统接口与界面使用 Java，封装视频使用下列 FFmpeg 库。

平台图标沿用桌面版 public/platform-icons 资源，仅用于识别对应平台。各商标属于其权利人。

FFmpeg 8.1.4

The Android app uses a file-only subset of FFmpeg 8.1.4 to remux MP4 and MPEG-TS. FFmpeg is copyright its respective contributors and is distributed under LGPL 2.1 or later. See LGPL.txt and FFmpeg-LICENSE.txt in the APK. The matching unmodified FFmpeg source archive is included in the Android corresponding source download. Rebuild and relink libvideomux.so with native/build.sh. No remote FFmpeg service, FFmpeg CLI or x264 encoder is included.

对应源码及构建说明
https://github.com/cncfeso/video-downloader/tree/android-v2.0.0/android

WeChat MP Tools

The Tencent Yuanbao request flow is adapted from wechat-mp-tools v2.3.6 via the desktop client.
https://github.com/x554960766/wechat-mp-tools/blob/v2.3.6/backend/channels.py

MIT License

Copyright (c) 2026 xuyi

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

DISCLAIMER: This software is provided for educational and personal research
purposes only. The author does not assume any responsibility for unauthorized
access, data loss, or system issues arising from the use of this tool. Use it
at your own risk.
