#!/usr/bin/env python3
"""Package the Android app with JDK 17, Cargo and the official Android SDK."""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

root = Path(__file__).resolve().parent
src = root / "app/src/main"
out = root / "out"
manifest = src / "AndroidManifest.xml"
version = ET.parse(manifest).getroot().get("{http://schemas.android.com/apk/res/android}versionName")
windows = os.name == "nt"
exe = ".exe" if windows else ""
sdk = Path(os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or "android-sdk")
tools = sdk / "build-tools/36.0.0"
platform = sdk / "platforms/android-36/android.jar"
jdk = Path(os.environ.get("JAVA_HOME", "")) / "bin"
java = jdk / ("java" + exe)
javac = jdk / ("javac" + exe)
aapt = tools / ("aapt2" + exe)
signer = tools / "lib/apksigner.jar"

def run(*args):
    subprocess.run([str(arg) for arg in args], check=True)

def build(work, release):
    classes = work / "classes"
    generated = work / "generated"
    assets = work / "assets"
    dex = work / "dex"
    for folder in [classes, generated, assets, dex]:
        folder.mkdir()
    shutil.copyfile(root.parent / "LICENSE", assets / "LICENSE.txt")
    shutil.copyfile(root / "NOTICE.md", assets / "NOTICE.txt")
    shutil.copyfile(root / "native/COPYING.LGPLv2.1", assets / "LGPL.txt")
    shutil.copyfile(root / "native/FFmpeg-LICENSE.md", assets / "FFmpeg-LICENSE.txt")
    run(sys.executable, root.parent / "scripts/rust_notices.py", assets / "Rust-NOTICES.txt",
        "aarch64-linux-android", "armv7-linux-androideabi", "i686-linux-android", "x86_64-linux-android")
    resources = work / "resources.zip"
    base = work / "base.apk"
    run(aapt, "compile", "--dir", src / "res", "-o", resources)
    run(aapt, "link", "-o", base, "-I", platform, "--manifest", manifest,
        "-A", assets, "--java", generated, "--auto-add-overlay", resources)
    sources = sorted((src / "java").rglob("*.java")) + sorted(generated.rglob("*.java"))
    run(javac, "-J-Dfile.encoding=UTF-8", "--release", "8", "-encoding", "UTF-8",
        "-g:source,lines", "-classpath", platform, "-d", classes, *sources)
    jar = work / "classes.jar"
    with ZipFile(jar, "w", ZIP_DEFLATED) as pack:
        for file in sorted(classes.rglob("*.class")):
            pack.write(file, file.relative_to(classes).as_posix())
    run(java, "-Xmx768m", "-cp", tools / "lib/d8.jar", "com.android.tools.r8.D8",
        "--release", "--min-api", "29", "--lib", platform, "--output", dex, jar)
    with ZipFile(base, "a", ZIP_STORED) as pack:
        for file in dex.glob("*.dex"):
            pack.write(file, file.name)
        arches = ["armeabi-v7a", "arm64-v8a", "x86", "x86_64"]
        included = 0
        for abi in arches:
            lib = out / "lib" / abi / "libvideomux.so"
            if not lib.is_file():
                if release:
                    sys.exit(f"Missing {lib}. Run bash native/build.sh first.")
                continue
            engine = lib.with_name("libvideocore.so")
            if not engine.exists():
                if release:
                    sys.exit(f"Missing {engine}. Run python build_rust.py first.")
                continue
            for native in [lib, engine]:
                pack.write(native, "lib/" + abi + "/" + native.name, ZIP_DEFLATED)
            included += 1
        if not included:
            sys.exit("Build at least one local ABI with native/build.sh and build_rust.py.")
    aligned = work / "aligned.apk"
    run(tools / ("zipalign" + exe), "-P", "16", "-f", "4", base, aligned)
    apk = work / "app.apk"
    if release:
        key = Path(os.environ["ANDROID_KEYSTORE"])
        alias = os.environ["ANDROID_KEY_ALIAS"]
        if not os.environ.get("ANDROID_KEY_PASSWORD"):
            sys.exit("Set ANDROID_KEY_PASSWORD. Passwords must not be passed as command-line arguments.")
        password = "env:ANDROID_KEY_PASSWORD"
    else:
        key = out / "development.p12"
        alias = "local"
        password = "pass:android"
        if not key.exists():
            run(jdk / ("keytool" + exe), "-genkeypair", "-keystore", key, "-storetype", "PKCS12",
                "-storepass", "android", "-keypass", "android", "-alias", alias,
                "-keyalg", "RSA", "-keysize", "2048", "-validity", "3650",
                "-dname", "CN=Local Development", "-noprompt")
    run(java, "-jar", signer, "sign", "--ks", key, "--ks-key-alias", alias,
        "--ks-pass", password, "--key-pass", password, "--v4-signing-enabled", "false",
        "--out", apk, aligned)
    run(java, "-jar", signer, "verify", "--verbose", "--print-certs", apk)
    run(tools / ("zipalign" + exe), "-c", "-P", "16", "4", apk)
    name = "VideoDownloader-" + version + "-android" + ("" if release else "-local") + ".apk"
    target = out / name
    shutil.copyfile(apk, target)
    print(target)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", action="store_true", help="Use your private signing key.")
    options = parser.parse_args()
    for program in (java, javac, aapt, platform, signer):
        if not program.is_file():
            sys.exit(f"Missing {program}. Check JAVA_HOME, ANDROID_HOME and the installed SDK packages.")
    out.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out) as directory:
        build(Path(directory), options.release)
