"""Build Workspace and its direct-chat sidecar for one desktop target."""

import argparse
import json
import os
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
TARGETS = {
    "aarch64-apple-darwin": ("darwin", "arm64"),
    "x86_64-pc-windows-gnu": ("windows", "amd64"),
    "x86_64-pc-windows-msvc": ("windows", "amd64"),
    "x86_64-unknown-linux-gnu": ("linux", "amd64"),
    "aarch64-unknown-linux-gnu": ("linux", "arm64"),
}


def run(*args, **kwargs):
    subprocess.run(args, cwd=ROOT, check=True, **kwargs)


def output(*args, cwd=ROOT, **kwargs):
    return subprocess.check_output(args, text=True, cwd=cwd, **kwargs).strip()


def go_notices(env):
    def go(*args):
        return output("go", *args, cwd=ROOT / "remote", env=env)

    notice = Path(go("env", "GOROOT")) / "LICENSE"
    if not notice.exists():
        major, minor, *_ = go("env", "GOVERSION").removeprefix("go").split(".")
        notice = Path("/usr/share/doc") / f"golang-{major}.{minor}-src" / "copyright"
    notices = ["Go\n" + notice.read_text(encoding="utf-8")]
    modules = go("list", "-buildvcs=false", "-deps", "-f",
                 "{{with .Module}}{{if not .Main}}{{.Path}}@{{.Version}} {{.Dir}}{{end}}{{end}}", ".")
    for line in sorted(set(modules.splitlines())):
        name, directory = line.split(" ", 1)
        notices.append(name + "\n" + (Path(directory) / "LICENSE").read_text(encoding="utf-8"))
    return "\n\n".join(notices)


def rust_notices(metadata):
    # Group identical notices, retaining the crate names and versions for each.
    notices = {}
    for crate in metadata["packages"]:
        if not crate["source"]:
            continue
        root = Path(crate["manifest_path"]).parent
        files = [f for f in root.iterdir() if f.is_file() and
                 f.name.lower().startswith(("license", "licence", "notice", "copying"))]
        text = "\n".join(f.read_text(encoding="utf-8", errors="replace") for f in sorted(files))
        label = f"{crate['name']} {crate['version']} ({crate['license']})"
        notices.setdefault(text or crate["repository"] or "", []).append(label)
    return "\n\n".join("\n".join(labels) + "\n" + body for body, labels in notices.items())


def stage_app(payload, env, metadata, target, target_args):
    windows = env["GOOS"] == "windows"
    suffix = ".exe" if windows else ""
    payload.mkdir()
    helper = payload / ("Workspace.Remote" + suffix)
    subprocess.run(["go", "build", "-buildvcs=false", "-trimpath", "-ldflags=-s -w",
                    "-o", helper, "."], cwd=ROOT / "remote", env=env, check=True)
    run("cargo", "build", "--release", "--locked", *target_args)
    binary = Path(metadata["target_directory"])
    if target_args:
        binary = binary / target
    shutil.copy2(binary / "release" / ("workspace" + suffix), payload / ("Workspace" + suffix))
    licenses = payload / "licenses"
    licenses.mkdir()
    for name in ("xterm", "addon-fit", "addon-unicode11", "markdown-it"):
        shutil.copy2(ROOT / "licenses" / (name + ".txt"), licenses)
    shutil.copy2(ROOT / "remote" / "LICENSE.agent-done", licenses)
    (licenses / "Go.txt").write_text(go_notices(env), encoding="utf-8")
    (licenses / "Rust.txt").write_text(rust_notices(metadata), encoding="utf-8")
    if windows:
        shutil.copy2(ROOT / "licenses/WebView2Loader.txt", licenses)
        (payload / "app").mkdir()
        for name in ["bridge.py", "voice.py", "reverse.py"]:
            shutil.copy2(ROOT / "app" / name, payload / "app")
        if target.endswith("-gnu"):
            # The GNU build imports the DLL supplied by the locked webview2-com-sys crate.
            crate = next(p for p in metadata["packages"] if p["name"] == "webview2-com-sys")
            shutil.copy2(Path(crate["manifest_path"]).parent / "x64/WebView2Loader.dll", payload)


def archive(folder, name, include_root=False):
    path = folder.parent / name
    base = folder.parent if include_root else folder
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(folder.rglob("*")):
            if f.is_file():
                z.write(f, f.relative_to(base).as_posix())
    with zipfile.ZipFile(path) as z:
        if z.testzip():
            raise RuntimeError("ZIP integrity check failed")
    path.replace(DIST / name)


def windows_package(payload, portable_only):
    archive(payload, "Workspace-win-x64.zip")
    if portable_only:
        return
    stage = payload.parent
    install, remove = ["!macro InstallPayload"], ["!macro RemovePayload"]
    for folder in (payload, payload / "app", payload / "licenses"):
        destination = "$INSTDIR" + ("" if folder == payload else "\\" + folder.name)
        install.append(f'SetOutPath "{destination}"')
        for source in sorted(f for f in folder.iterdir() if f.is_file()):
            install.append(f'File "{source.relative_to(ROOT)}"')
            remove.append(f'Delete "{destination}\\{source.name}"')
        if folder != payload:
            remove.append(f'RMDir "{destination}"')
    include = stage / "payload.nsh"
    include.write_text("\n".join(install + ["!macroend"] + remove + ["!macroend", ""]), encoding="utf-8")
    flag = "/" if os.name == "nt" else "-"
    run("makensis", flag + "V2", flag + "DStage=" + stage.name, "installer.nsi")
    name = "Workspace-Setup-x64.exe"
    (stage / name).replace(DIST / name)


def mac_package(payload):
    app = payload.parent / "Workspace.app"
    contents = app / "Contents"
    macos = contents / "MacOS"
    macos.mkdir(parents=True)
    for name in ("Workspace", "Workspace.Remote"):
        (payload / name).rename(macos / name)
    resources = contents / "Resources"
    (payload / "licenses").rename(resources)
    png = (ROOT / "icons/icon.png").read_bytes()
    if struct.unpack(">II", png[16:24]) != (256, 256):
        raise ValueError("The ic08 icon must be 256 x 256")
    (resources / "Workspace.icns").write_bytes(
        struct.pack(">4sI4sI", b"icns", len(png) + 16, b"ic08", len(png) + 8) + png
    )
    config = json.loads((ROOT / "tauri.conf.json").read_text(encoding="utf-8"))
    info = dict(CFBundleDevelopmentRegion="zh_CN", CFBundleDisplayName="Workspace",
                CFBundleName="Workspace", CFBundleExecutable="Workspace", CFBundlePackageType="APPL",
                CFBundleIdentifier=config["identifier"], CFBundleInfoDictionaryVersion="6.0",
                CFBundleShortVersionString=config["version"], CFBundleVersion=config["version"],
                CFBundleIconFile="Workspace.icns", NSHighResolutionCapable=True,
                LSMinimumSystemVersion=config["bundle"]["macOS"]["minimumSystemVersion"],
                NSPrincipalClass="NSApplication", LSApplicationCategoryType="public.app-category.developer-tools",
                NSLocalNetworkUsageDescription="通过 SSH 连接你指定的局域网主机。")
    (contents / "Info.plist").write_bytes(plistlib.dumps(info))
    if sys.platform == "darwin":
        run("codesign", "--force", "--sign", "-", macos / "Workspace.Remote")
        run("codesign", "--force", "--sign", "-", app)
        run("codesign", "--verify", "--deep", "--strict", app)
    else:
        run("rcodesign", "sign", "-C", os.devnull, app)
    archive(app, "Workspace-Mac-arm64.zip", include_root=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=TARGETS)
    parser.add_argument("--cache", type=Path, default=ROOT / "target" / "downloads")
    parser.add_argument("--portable-only", action="store_true", help="skip the Windows NSIS installer")
    args = parser.parse_args()
    host = next(s.split()[1] for s in output("rustc", "-vV").splitlines() if s.startswith("host:"))
    target = args.target or host
    if target not in TARGETS:
        parser.error("Unsupported platform: " + target)
    goos, arch = TARGETS[target]
    env = dict(os.environ, GOOS=goos, GOARCH=arch, CGO_ENABLED="0")
    run(sys.executable, "restore.py", "--cache", args.cache.resolve())
    metadata = json.loads(output("cargo", "metadata", "--format-version=1", "--locked",
                                 "--filter-platform", target))
    DIST.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        payload = Path(tmp) / "Workspace"
        stage_app(payload, env, metadata, target, ["--target", target] if args.target else [])
        if goos == "windows":
            windows_package(payload, args.portable_only)
        elif goos == "darwin":
            mac_package(payload)
        else:
            name = f"Workspace-linux-{arch}.tar.gz"
            with tarfile.open(payload.parent / name, "w:gz") as tar:
                tar.add(payload, arcname="Workspace")
            (payload.parent / name).replace(DIST / name)
    print(f"{target}: {DIST}")


if __name__ == "__main__":
    main()
