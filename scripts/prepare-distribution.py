"""Assemble the notices and corresponding source for Windows and macOS."""

import gzip
import hashlib
import importlib.metadata
import shutil
import ssl
import subprocess
import sys
import sysconfig
import urllib.request
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "resources" / "engine"
DISTRIBUTION = ROOT / "resources" / "distribution"
CACHE = ROOT / "engine-build" / "vendor"
FFMPEG_PACKAGE = ROOT / "node_modules" / "ffmpeg-static"
FFMPEG_RELEASE = "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1"
FFMPEG_HASH = "04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00"
FFPROBE_HASH = "3a7e2dc003dc2cd1472827e4c7c4f056ae1ae0ae7c5bbc580c99b49827351ba4"
FFPROBE_ARCHIVE_HASH = "f309e6223ad89d2fe54bccd420a7709b66fd27540674e92309578ed491a43c8d"
FFMPEG_SOURCE_HASH = "8684f4b00f94b85461884c3719382f1261f0d9eb3d59640a1f4ac0873616f968"
FFMPEG_LICENSE_HASH = "8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903"
FFMPEG_BUILD_HASH = "a636a7183c58006351acbaf35303c0ed85c6e1320fd4e80de453ba6157de6311"


def matches_hash(path, expected):
    if not path.is_file():
        return False
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == expected


def save_verified(stream, path, expected):
    temporary = path.with_name(path.name + ".part")
    try:
        with temporary.open("wb") as output:
            shutil.copyfileobj(stream, output)
        if not matches_hash(temporary, expected):
            raise RuntimeError(f"SHA-256 mismatch: {path.name}")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def fetch(url, path, expected):
    if matches_hash(path, expected):
        return
    print(f"Fetching {path.name}", flush=True)
    request = urllib.request.Request(url, headers={"User-Agent": "VideoDownloaderBuild/1.1"})
    with urllib.request.urlopen(request, timeout=90) as response:
        save_verified(response, path, expected)


def prepare_ffmpeg():
    if not matches_hash(ENGINE / "ffmpeg.exe", FFMPEG_HASH):
        raise RuntimeError("Run pnpm engine:build with the pinned Windows FFmpeg first.")
    probe = ENGINE / "ffprobe.exe"
    if not matches_hash(probe, FFPROBE_HASH):
        archive = CACHE / "ffprobe-win32-x64.gz"
        fetch(f"{FFMPEG_RELEASE}/{archive.name}", archive, FFPROBE_ARCHIVE_HASH)
        with gzip.open(archive, "rb") as stream:
            save_verified(stream, probe, FFPROBE_HASH)
    source = CACHE / "ffmpeg-6.1.1.tar.xz"
    fetch(f"https://ffmpeg.org/releases/{source.name}", source, FFMPEG_SOURCE_HASH)
    for suffix, target, expected in (
        ("LICENSE", "FFmpeg-LICENSE.txt", FFMPEG_LICENSE_HASH),
        ("README", "FFmpeg-build.txt", FFMPEG_BUILD_HASH),
    ):
        with (FFMPEG_PACKAGE / f"ffmpeg.exe.{suffix}").open("rb") as stream:
            save_verified(stream, DISTRIBUTION / target, expected)
    return source


def list_source_files():
    manifest = ROOT / "SOURCE-FILES.txt"
    if (ROOT / ".git").exists():
        files = subprocess.check_output(
            ["git", "ls-files", "-z", "--cached"],
            cwd=ROOT,
        ).decode("utf-8").split("\0")
    else:
        files = manifest.read_text(encoding="utf-8").splitlines()
    source = set()
    for name in files:
        relative = Path(name)
        file = ROOT / relative
        if relative.is_absolute() or ".." in relative.parts:
            raise RuntimeError(f"Invalid source manifest entry: {name}")
        if file.is_file() and file.resolve().is_relative_to(ROOT):
            source.add(relative.as_posix())
    return sorted(source)


def write_dependency_notices(archive):
    python_license = Path(sys.base_prefix) / "LICENSE.txt"
    if python_license.is_file():
        archive.write(python_license, "dependencies/Python-LICENSE.txt")
    python_ssl_source = Path(ssl.__file__)
    python_distrust_list = python_ssl_source.with_name("codex-rejected-cas.pem")
    if python_distrust_list.is_file():
        archive.write(python_ssl_source, "dependencies/ssl.py")
        archive.write(python_distrust_list, "dependencies/codex-rejected-cas.pem")
    installed = sorted(importlib.metadata.distributions(), key=lambda dist: dist.metadata["Name"].lower())
    versions = [f'{dist.metadata["Name"]}=={dist.version}' for dist in installed]
    archive.writestr("dependencies/python-versions.txt", "\n".join(versions) + "\n")
    for dist in installed:
        name = dist.metadata["Name"]
        metadata = dist.read_text("METADATA")
        if metadata:
            archive.writestr(f"dependencies/{name}/METADATA.txt", metadata)
        for filename in dist.files or ():
            if filename.name.lower().startswith(("license", "copying", "notice", "copyright")):
                path = filename.locate()
                if path.is_file():
                    archive.write(path, f"dependencies/{name}/{filename.as_posix()}")


def write_source_archive(vendor_sources):
    source_files = list_source_files()
    target = DISTRIBUTION / "CorrespondingSource.zip"
    temporary = target.with_name(target.name + ".part")
    try:
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name in source_files:
                archive.write(ROOT / name, name)
            archive.writestr("SOURCE-FILES.txt", "\n".join(source_files) + "\n")
            for source in vendor_sources:
                archive.write(source, f"vendor/ffmpeg/{source.name}", zipfile.ZIP_STORED)
            archive.write(DISTRIBUTION / "FFmpeg-LICENSE.txt", "vendor/ffmpeg/LICENSE.txt")
            archive.write(DISTRIBUTION / "FFmpeg-build.txt", "vendor/ffmpeg/BUILD.txt")
            archive.write(DISTRIBUTION / "Rust-NOTICES.txt", "dependencies/Rust-NOTICES.txt")
            write_dependency_notices(archive)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    if sys.platform != "darwin" and sysconfig.get_platform() != "win-amd64":
        raise SystemExit("The Windows x64 installer requires x64 Python for Windows.")
    CACHE.mkdir(parents=True, exist_ok=True)
    DISTRIBUTION.mkdir(parents=True, exist_ok=True)
    if sys.platform == "darwin":
        vendor_sources = sorted((ROOT / "engine-build/mac-sources").glob("*.tar.*"))
        if len(vendor_sources) != 2 or not all((ENGINE / tool).is_file() for tool in ("media-engine", "site-extractor", "ffmpeg", "ffprobe")):
            raise RuntimeError("Build the native engine, FFmpeg and x264 first.")
    else:
        vendor_sources = [prepare_ffmpeg()]
    for name in ("LICENSE", "LICENSING.md", "THIRD_PARTY_NOTICES.md"):
        shutil.copyfile(ROOT / name, DISTRIBUTION / name)
    shutil.copyfile(ROOT / "README.md", DISTRIBUTION / "视频下载器使用手册.md")
    subprocess.run([sys.executable, ROOT / "scripts/rust_notices.py", DISTRIBUTION / "Rust-NOTICES.txt"], check=True)
    write_source_archive(vendor_sources)
    print(f"Prepared {sys.platform} distribution files in {DISTRIBUTION}")


if __name__ == "__main__":
    main()
