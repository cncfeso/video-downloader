"""Cross compile the shared Rust library with Android NDK r29 and 16 KiB alignment."""
from pathlib import Path
import os
import platform
import subprocess
import shutil
import sys

root = Path(__file__).resolve().parent
targets = {"arm64-v8a": "aarch64-linux-android", "armeabi-v7a": "armv7-linux-androideabi",
           "x86_64": "x86_64-linux-android", "x86": "i686-linux-android"}


def build(abis):
    machine = {"Darwin": "darwin", "Windows": "windows", "Linux": "linux"}[platform.system()] + "-x86_64"
    tools = Path(os.environ["ANDROID_NDK_HOME"]) / "toolchains/llvm/prebuilt" / machine / "bin"
    suffix = ".exe" if os.name == "nt" else ""
    for abi in abis:
        target = targets[abi]
        key = "CARGO_TARGET_" + target.upper().replace("-", "_")
        triple = target.replace("armv7-", "armv7a-") + "29"
        env = dict(os.environ)
        env[key + "_LINKER"] = str(tools / ("clang" + suffix))
        # Do not embed the builder's Cargo home or checkout path in panic locations.
        cargo_home = Path(env.get("CARGO_HOME", Path.home() / ".cargo")).resolve()
        env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join([
            "-C", f"link-arg=--target={triple}", "-C", "link-arg=-Wl,-z,max-page-size=16384",
            "-C", "link-arg=-Wl,-soname,libvideocore.so", "-C", "link-arg=-Wl,-z,relro,-z,now",
            f"--remap-path-prefix={cargo_home}=/cargo", f"--remap-path-prefix={root.parent}=/source",
        ])
        subprocess.run(["cargo", "build", "--locked", "--lib", "--release", "--target", target],
                       cwd=root.parent, check=True, env=env)
        dest = root / "out/lib" / abi
        dest.mkdir(parents=True, exist_ok=True)
        artifacts = Path(env.get("CARGO_TARGET_DIR", root.parent / "target"))
        shutil.copyfile(artifacts / target / "release/libvideocore.so", dest / "libvideocore.so")
        print("Rust ready:", abi, flush=True)


if __name__ == "__main__":
    build(sys.argv[1:] or list(targets))
