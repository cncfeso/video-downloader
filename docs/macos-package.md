# 视频下载器 2.0.0 Mac 版

使用原生 Apple 芯片或 Intel Mac 构建对应的安装包。需要 Xcode 命令行工具、pkg-config、Node 24、pnpm 11.8.0 、Python 3.12 和 Rust 1.101.0。确认 python3 指向 3.12。请在新的源码目录操作，勿在工作目录中混用两种芯片的依赖。

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
FFMPEG_BIN=/usr/bin/false pnpm install --frozen-lockfile
pnpm run lint
pnpm run test
pnpm run package:mac
```

`FFMPEG_BIN` 只用于跳过 npm 的预编译媒体工具下载。打包时从固定源码编译 FFmpeg、ffprobe 和 x264。Cargo 按 Cargo.lock 编译本机架构的 Rust 下载核心。PyInstaller 仅封装第三方平台元数据组件。打包脚本验证 DMG 和其中的程序签名，测试媒体编码、检查和本机下载。产物在 release/2.0.0 下。

下载与自己的芯片匹配的 DMG，将“视频下载器”拖到“应用程序”。本版采用本地临时签名，未通过 Apple Developer ID 签名和公证。若系统拦截，请先核对来源和 SHA-256，只在确认可信后参考 [Apple 的说明](https://support.apple.com/zh-cn/102445)。不要关闭系统安全保护。

软件在“下载”目录保存文件，也能通过“更改保存位置”另选文件夹。登录信息保留在这台 Mac 的应用数据目录。微信视频号首次使用需要重新扫码登录。
