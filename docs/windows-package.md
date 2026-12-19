# Windows 安装包构建

开发机器需要 Windows x64、Node.js 24、pnpm 11.8.0 和 Windows x64 Python 3.12。
从源码包解压后，可使用其中的文件清单生成对应源码。Git 检出目录则从 Git
读取 Git 跟踪的文件列表。下载依赖只发生在构建时。

```powershell
pnpm install --frozen-lockfile
pnpm run lint
pnpm run test
pnpm run package:win
```

安装包生成到 `release/<版本>/VideoDownloader-<版本>-win-x64.exe`。
安装包内附 Electron、解析引擎、FFmpeg、ffprobe 和对应源码，按当前
Windows 用户安装。安装目录下的 `resources/distribution` 可查阅源码与许可。
使用预置依赖时，源码包内的 `dependencies/python-versions.txt` 列出了构建
所用 Python 包的版本。

安装完成后，运行下面的命令检查安装目录、版本、内置媒体处理工具、手册及对应源码。安装位置有变时，请改为实际路径。

```powershell
python -X utf8 scripts/verify-package.py "$env:LOCALAPPDATA\Programs\share-video-downloader"
```
