"""Collect the locked target dependency notices without recording local paths."""
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def run(*args):
    return subprocess.check_output(args, cwd=ROOT, encoding="utf-8")


def notices(path, targets=()):
    if not targets:
        targets = [next(line[6:] for line in run("rustc", "-vV").splitlines() if line.startswith("host: "))]
    packages = {}
    for target in targets:
        data = json.loads(run("cargo", "metadata", "--format-version", "1", "--locked", "--filter-platform", target))
        included = {node["id"] for node in data["resolve"]["nodes"]}
        for pkg in data["packages"]:
            if pkg["source"] and pkg["id"] in included:
                packages[(pkg["name"], pkg["version"])] = pkg
    if not packages:
        raise SystemExit("Cargo returned an empty dependency graph")
    lines = ["Rust dependency notices", "", "Compiler: " + run("rustc", "--version").strip(),
             "Rust standard library: https://www.rust-lang.org/policies/licenses",
             "Targets: " + ", ".join(sorted(targets)), "",
             "This inventory includes build tools and optional target dependencies.", ""]
    for (name, version), pkg in sorted(packages.items()):
        folder = Path(pkg["manifest_path"]).parent
        lines.extend(["=" * 72, f'{name} {version}   {pkg["license"] or "See license below"}',
                      f"https://crates.io/crates/{name}/{version}", ""])
        candidates = set()
        for directory in [folder, folder / "LICENSES", folder / "licenses"]:
            if directory.is_dir():
                for file in directory.iterdir():
                    if file.is_file() and (directory != folder or file.name.lower().startswith(
                            ("license", "licence", "copyright", "notice", "copying", "unlicense"))):
                        candidates.add(file)
        if pkg["license_file"]:
            candidates.add(folder / pkg["license_file"])
        for file in sorted(candidates, key=lambda p: p.relative_to(folder).as_posix()):
            if not file.resolve().is_relative_to(folder.resolve()):
                raise RuntimeError(f"Invalid notice for {name}")
            lines.extend([file.relative_to(folder).as_posix(), file.read_text(encoding="utf-8", errors="replace").strip(), ""])
    path.write_text("\n".join(lines), encoding="utf-8", newline="\n")
    print(f"Collected notices for {len(packages)} locked Rust dependencies")


if __name__ == "__main__":
    notices(Path(sys.argv[1]), sys.argv[2:])
