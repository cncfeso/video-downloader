"""Verify the tools inside a mounted macOS DMG or an installed Windows app."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import platform
import plistlib
import subprocess
import sys
import tempfile
from threading import Thread
import zipfile


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run(*args, request=None, timeout=120):
    env = os.environ.copy()
    env.update(NO_PROXY="127.0.0.1,localhost", no_proxy="127.0.0.1,localhost")
    proc = subprocess.run(
        args, env=env, capture_output=True, timeout=timeout, encoding="utf-8", errors="replace",
        input=json.dumps(request, ensure_ascii=False) if request is not None else "",
    )
    require(proc.returncode == 0, f"{args[0]} exited {proc.returncode}\n{proc.stdout[-3000:]}\n{proc.stderr[-3000:]}")
    return proc.stdout.strip()


def copy_from_image(dmg, temp):
    run("hdiutil", "verify", dmg, timeout=300)
    mount = temp / "volume"
    mount.mkdir()
    run("hdiutil", "attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg)
    try:
        apps = [p for p in mount.glob("*.app") if p.is_dir() and not p.is_symlink()]
        require(len(apps) == 1, f"Expected a single application in {dmg.name}")
        app = temp / apps[0].name
        run("ditto", apps[0], app, timeout=300)
    finally:
        run("hdiutil", "detach", mount)
    return app


def check_distribution(resources):
    root = Path(__file__).resolve().parents[1]
    app_version = json.loads((root / "package.json").read_bytes())["version"]
    distribution = resources / "distribution"
    require((distribution / "视频下载器使用手册.md").read_bytes() == (root / "README.md").read_bytes(), "Manual mismatch")
    require((distribution / "Rust-NOTICES.txt").is_file(), "Missing Rust notices")
    require(not (resources / "engine/fonts").exists(), "Unexpected subtitle fonts")
    with (resources / "app.asar").open("rb") as stream:
        header = stream.read(16)
        size = int.from_bytes(header[12:16], "little")
        require(0 < size < 32 * 1024 * 1024, "Invalid application header")
        files = json.loads(stream.read(size))["files"]
    packages = files.get("node_modules", {}).get("files", {})
    require(not any(k.startswith("sherpa-onnx") or k in {"opencc-js", "electron-updater"} for k in packages), "Unused modules found")
    require(set(files["dist-electron"]["files"]) == {"main", "preload"}, "Unexpected entry points")
    with zipfile.ZipFile(distribution / "CorrespondingSource.zip") as source:
        require(source.read("dependencies/Rust-NOTICES.txt") == (distribution / "Rust-NOTICES.txt").read_bytes(), "Rust notices mismatch")
        required = {"scripts/rust_notices.py", "rust/main.rs", "rust/transfer.rs", "rust/desktop/session.rs", "Cargo.toml", "Cargo.lock", "engine/extractor.py", "src/App.tsx", "package.json", "LICENSE", "README.md",
                    "scripts/verify-package.py", "electron/services/native-tasks.ts", "docs/scaffold-LICENSE"}
        require(required.issubset(source.namelist()), "Missing application sources or license")
        require(source.testzip() is None, "Damaged corresponding source archive")
        require(json.loads(source.read("package.json"))["version"] == app_version, "Wrong source version")
        for filename in required:
            require(source.read(filename) == (root / filename).read_bytes(), f"Mismatched source: {filename}")
        require(not any(n.startswith(("engine/fonts/", "node_modules/", ".venv/", ".git/")) for n in source.namelist()), "Unexpected build content")
    print(f"Verified {app_version} distribution, runtime dependencies, source archive and manual", flush=True)
    return app_version


def check_bundle(app):
    run("codesign", "--verify", "--deep", "--strict", "--verbose=2", app)
    contents = app / "Contents"
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    resources = contents / "Resources"
    engine_dir = resources / "engine"
    version = check_distribution(resources)
    require(info["CFBundleShortVersionString"] == version, "App version mismatch")
    host = platform.machine()
    require(host in ("x86_64", "arm64"), f"Unsupported architecture {host}")
    executables = [contents / "MacOS" / info["CFBundleExecutable"]]
    executables.extend(engine_dir / name for name in ("media-engine", "site-extractor", "ffmpeg", "ffprobe"))
    for binary in executables:
        require(binary.is_file() and os.access(binary, os.X_OK), f"Not executable: {binary}")
        archs = run("lipo", "-archs", binary).split()
        require(host in archs, f"{binary.name} lacks {host}: {archs}")
        print(f"{binary.name}: {' '.join(archs)}", flush=True)
    print(f"Verified disk image, application signature and sources for {info['CFBundleShortVersionString']}", flush=True)
    return engine_dir


def check_media(engine_dir, temp):
    def binary(name):
        return engine_dir / (name + ".exe" if sys.platform == "win32" else name)

    ffmpeg = binary("ffmpeg")

    def engine(operation, **options):
        payload = {"operation": operation, "ffmpeg": str(ffmpeg), **options}
        output = run(binary("media-engine"), request=payload)
        for line in output.splitlines():
            event = json.loads(line)
            if event.get("kind") == "result":
                return event["result"]
        raise RuntimeError(f"Missing {operation} result: {output[-1500:]}")

    version = engine("version")["version"]
    require(engine("version")["engine"] == "rust" and version == json.loads((Path(__file__).resolve().parents[1] / "package.json").read_bytes())["version"], "Wrong Rust backend version")
    provider = json.loads(run(binary("site-extractor"), request={"operation": "version"}))["result"]["version"]
    print(f"Rust {version}, yt-dlp metadata plugin {provider} and HTTPS context ready", flush=True)
    web = temp / "source"
    web.mkdir()
    sample = web / "sample.mp4"
    run(ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "2",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-movflags", "+faststart", sample)
    probe = json.loads(run(binary("ffprobe"), "-v", "error", "-show_entries",
                           "stream=codec_name", "-of", "json", sample))
    codecs = {stream["codec_name"] for stream in probe["streams"]}
    require({"h264", "aac"} <= codecs, f"Unexpected sample codecs: {codecs}")
    metadata = engine("inspect", input=str(sample))
    require(metadata["video"] and metadata["durationSeconds"] >= 1.9, f"Invalid media inspection: {metadata}")

    destination = temp / ("下载 测试目录" if sys.platform == "win32" else "下载 测试?目录")
    destination.mkdir()
    handler = partial(SimpleHTTPRequestHandler, directory=str(web))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            result = engine("download", url=f"http://127.0.0.1:{server.server_port}/{sample.name}",
                            workMode="download", format="best", retries=0, timeout=10,
                            output=str(destination / "media.%(ext)s"))
        finally:
            server.shutdown()
            worker.join()
    saved = destination / "media.mp4"
    require(result["files"] == [str(saved)], f"Unexpected output: {result['files']}")
    require(sample.read_bytes() == saved.read_bytes(), "Downloaded bytes do not match the source")
    print("H.264/AAC encoding, ffprobe, engine inspection and loopback download passed", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path, help="DMG on macOS or installed application directory on Windows")
    image = parser.parse_args().package.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="verify-video-") as folder:
        temp = Path(folder).resolve()
        if sys.platform == "win32":
            require((image / "视频下载器.exe").is_file(), "Application not installed")
            check_distribution(image / "resources")
            check_media(image / "resources/engine", temp)
        else:
            require(sys.platform == "darwin" and image.is_file() and image.suffix.lower() == ".dmg", "Expected a DMG on macOS")
            check_media(check_bundle(copy_from_image(image, temp)), temp)
    print(f"Verified {image.name}", flush=True)


if __name__ == "__main__":
    main()
