# Third-party notices

视频下载器 is a modified build of Galaxy Downloader 0.8.0, revision
6fdc0303b406586fd6d06f46b3a75c18b5383519. The application and its modifications
are distributed under AGPL-3.0-only. The original simplified Windows interface was modified on 2026-11-08.
The 1.1.0 changes on 2026-12-19 unify the macOS and Windows source trees,
improve progress updates, retry handling and file publication, and trim the
desktop distribution.
The 1.1.1 changes on 2026-12-27 add media integrity checks, link selection,
compatibility with video streams of unknown dimensions and local history controls.
The Android 1.0.1 release on the same date updates HLS handling, MP4 validation,
media remuxing, file naming, shared links and the local history interface.
The 2.0.0 revision of 2026-12-31 introduces a common Rust core for desktop and
Android. Cargo.lock pins the dependencies. Rust-NOTICES.txt contains the
target-specific package inventory and license texts. Desktop packages retain
a separate metadata-only yt-dlp adapter. Android uses the platform HTTP stack
and a JNI bridge and does not distribute the Python adapter.
The installed `resources/distribution` directory contains the license, notices,
and `CorrespondingSource.zip` with the modified code and build scripts.

The macOS port keeps the same interface. Its FFmpeg and ffprobe are compiled
on the target CPU from the FFmpeg and x264 source archives included in
CorrespondingSource.zip under vendor/ffmpeg. See scripts/build-mac-ffmpeg.py,
FFmpeg-build.txt and FFmpeg-LICENSE.txt for source URLs, versions, configuration
and licenses. All distribution files are in Contents/Resources/distribution
inside the macOS application. The Windows binary details below apply only
to the Windows installer.

Scaffold: electron-vite/electron-vite-react, MIT, copyright 草鞋没号; license in docs/scaffold-LICENSE.
UI: bhwa233-download-api / galaxy-downloader, AGPL-3.0-only.
FFmpeg: GPL/LGPL depending on supplied build, source https://github.com/eugeneware/ffmpeg-static.
Windows x64 FFmpeg and ffprobe: Gyan 6.1.1 essentials build, GPL-3.0.
Original binaries: https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1.
Matching FFmpeg source: https://github.com/FFmpeg/FFmpeg/tree/e38092ef9395d7049f871ef4d5411eb410e283e0.
The source archive includes FFmpeg's 6.1.1 source release, original build
configuration, linked library version list, and license.
yt-dlp and dependencies: https://github.com/yt-dlp/yt-dlp.

Source-only components from the upstream project are retained for attribution.
The download client does not bundle or invoke the transcription worker,
subtitle fonts, or a model manager.
Local transcription pipeline and model catalogue adapted from nexmoe/VidBee, revision ce82483c3a71eae5cb7b7c2ad87cedd383da7499 (MIT).
Source and attribution: electron/services/processing/vendor/LICENSE.
Upstream transcription dependencies include sherpa-onnx-node (Apache-2.0) and OpenCC-JS (MIT).

## WeChat MP Tools

The direct Yuanbao request flow is adapted from [wechat-mp-tools v2.3.6](https://github.com/x554960766/wechat-mp-tools/blob/v2.3.6/backend/channels.py).

```text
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
```
