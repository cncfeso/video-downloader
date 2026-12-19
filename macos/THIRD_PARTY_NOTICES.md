# Third-party notices

视频下载器 is a modified build of Galaxy Downloader 0.8.0, revision
6fdc0303b406586fd6d06f46b3a75c18b5383519. The application and its modifications
are distributed under AGPL-3.0-only. The modifications were made on
2026-11-08 for a simplified Windows download interface.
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

Noto Sans CJK SC Regular and Bold: copyright Adobe and Google; SIL Open Font License 1.1.
Source: https://github.com/notofonts/noto-cjk/tree/main/Sans/OTF/SimplifiedChinese.
Fonts and license: engine/fonts/NotoSansCJKsc-Regular.otf, engine/fonts/NotoSansCJKsc-Bold.otf and engine/fonts/LICENSE.
Linux x64 FFmpeg: BtbN GPL static release build n8.1.3-9-g29e619e767, from autobuild-2026-09-30-13-08.
Source/build configuration: https://github.com/BtbN/FFmpeg-Builds/tree/autobuild-2026-09-30-13-08.
The shipped binary license is copied to resources/engine/ffmpeg-LICENSE.txt; archive SHA-256 is pinned in scripts/prepare-ffmpeg.py.

Local transcription pipeline and model catalogue adapted from nexmoe/VidBee, revision ce82483c3a71eae5cb7b7c2ad87cedd383da7499 (MIT).
Source and attribution: electron/services/processing/vendor/LICENSE.
Inference uses sherpa-onnx-node (Apache-2.0) and OpenCC-JS (MIT). Models are optional downloads with their own licences shown in the model manager.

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
