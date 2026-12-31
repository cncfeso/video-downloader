# 2.0.0 的 Rust 核心

电脑和安卓使用同一个 Cargo 包。桌面版运行 `media-engine`，安卓将相同代码编译成四种架构的 `libvideocore.so`。应用所需组件均随安装包提供。

## 从分享链接到保存

1. `rust/links.rs` 提取分享文案里的地址，合并重复链接，拒绝一次提交两个不同的视频。保留视频直链上的签名参数。
2. `rust/resolve.rs` 处理站点响应和视频直链。`rust/hls.rs` 读取 HLS 档位、初始化段、字节范围及播放列表，拒绝直播、缺口和加密列表。清晰度列表只展示可选的视频。
3. `rust/transfer.rs` 分块传输音频、视频和 HLS 片段。直链续传会核对来源标识、长度和响应范围。没有可靠的资源标识时从头下载。HLS 写完片段并同步到磁盘后才更新进度记录，重新打开时会截掉未提交的尾部。
4. `rust/media.rs` 检查 MP4 容器和片段结构，并逐包核对 TS 同步字节、传输错误标记和 PES 起始码。合并失败时丢弃相关播放列表的进度，以便重新取回片段。合并和轨道检查调用各平台的本地工具。检查通过后，桌面版以独占方式创建成品，安卓通过 MediaStore 发布到相册。

## 桌面端

- `rust/desktop/session.rs` 处理任务恢复、排队、清晰度锁定、取消、重试、重名和最终保存。后台工作进程只能提交当前这次尝试的结果。`rust/desktop/naming.rs` 兼容先前的文件名模板。
- `rust/desktop/http.rs` 使用系统 TLS。`rust/desktop/preview.rs` 和 `rust/desktop/tools.rs` 生成预览、合并和检查本地文件。FFmpeg 和 ffprobe 的媒体输入只允许本地文件。
- Electron 主进程通过私有标准输入输出与 Rust 通信，负责应用内浏览器、系统密钥存储、进程取消、文件对话框和通知。React 显示原有单视频界面。浏览器会话只使用本应用的 `persist:media` 分区。
- 站点需要页面或会话时继续使用本地浏览器适配器。`engine/extractor.py` 仅提供 yt-dlp 的元数据兼容接口。桌面发布版由 `electron/services/native-tasks.ts` 对接 Rust 任务管理器。仓库中原有多任务原型和命令行代码仍供旧工具及单元测试使用。

## 安卓端

`rust/android.rs` 通过 JNI 与 `Core.java` 交换请求和结果。网络使用系统 HTTPS，登录使用应用内 WebView。Java 保留原生界面、分享入口、前台服务、播放和相册访问。`libvideomux.so` 使用 FFmpeg 本地重封装。APK 不包含 Electron、Python 或桌面执行文件。

## 构建与升级

[Windows 构建](windows-package.md) · [macOS 构建](macos-package.md) · [Android 构建](../android/BUILDING.md) · [实测记录](test-links.md)

发布构建使用 Rust 1.101.0 和仓库中的 `Cargo.lock`。桌面端执行 `cargo build --locked --release --bin media-engine`。安卓端由 `android/build_rust.py` 指定对应的目标、链接器和 16 KiB 对齐。`scripts/rust_notices.py` 生成各平台依赖清单和许可证。

升级时请先完成正在下载的任务。桌面旧版已保存的任务会继续显示，旧版与新版的临时文件格式不同，恢复任务时可能重新传输。安卓更新需保留原应用和原签名。未完成的安卓任务在进程退出后需重新开始。
