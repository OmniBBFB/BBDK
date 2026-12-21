"""Restore the pinned x64 runtime files beside build.cmd using Python 3."""

import argparse
import hashlib
import io
from pathlib import Path
import tarfile
from urllib.request import urlopen
import zipfile


ROOT = Path(__file__).resolve().parent
PACKAGES = [
    (
        "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3537.50/"
        "microsoft.web.webview2.1.0.3537.50.nupkg",
        "5ea526bbd728adda0da4d31219267e96460494a427e4894c4e09d9f320f4b9aa",
        {
            "lib/net462/Microsoft.Web.WebView2.Core.dll": "Microsoft.Web.WebView2.Core.dll",
            "lib/net462/Microsoft.Web.WebView2.WinForms.dll": "Microsoft.Web.WebView2.WinForms.dll",
            "runtimes/win-x64/native/WebView2Loader.dll": "WebView2Loader.dll",
            "LICENSE.txt": "licenses/WebView2.txt",
        },
    ),
    (
        "https://api.nuget.org/v3-flatcontainer/ci.microsoft.terminal.wpf/1.25.260303002/"
        "ci.microsoft.terminal.wpf.1.25.260303002.nupkg",
        "3e639a019607432552f8bb3385b51d065ff8cb19608d4c7e17528c9481a10545",
        {
            "lib/net472/Microsoft.Terminal.Wpf.dll": "Microsoft.Terminal.Wpf.dll",
            "runtimes/win-x64/native/Microsoft.Terminal.Control.dll": "Microsoft.Terminal.Control.dll",
        },
    ),
    (
        "https://registry.npmjs.org/@xterm/xterm/-/xterm-6.0.0.tgz",
        "908e66e04af6c8dc6b00dd3b54de088e2e81e5ed866284fd6c2fb3c2d1c7a3f6",
        {
            "package/lib/xterm.js": "app/xterm.js",
            "package/css/xterm.css": "app/xterm.css",
            "package/LICENSE": "licenses/xterm.txt",
        },
    ),
    (
        "https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.11.0.tgz",
        "26003b4517a132b64e4ff228fd88a5fda3fff5e606c76093f6dcff772e9ecec0",
        {
            "package/lib/addon-fit.js": "app/addon-fit.js",
            "package/LICENSE": "licenses/addon-fit.txt",
        },
    ),
]


def package(url, digest, cache):
    name = url.rsplit("/", 1)[1]
    path = cache / name if cache else None
    cached = path and path.is_file()
    if cached:
        data = path.read_bytes()
    else:
        print(f"Downloading {name}", flush=True)
        with urlopen(url, timeout=90) as response:
            data = response.read()
    if hashlib.sha256(data).hexdigest() != digest:
        raise SystemExit(f"SHA-256 mismatch for {path if cached else url}")
    if path and not cached:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return io.BytesIO(data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, help="reuse verified archives and save new downloads here")
    args = parser.parse_args()
    files = {}
    for url, digest, members in PACKAGES:
        source = package(url, digest, args.cache)
        if url.endswith(".nupkg"):
            with zipfile.ZipFile(source) as archive:
                # The Terminal package uses backslashes even on non-Windows hosts.
                names = {name.replace("\\", "/"): name for name in archive.namelist()}
                for member, target in members.items():
                    files[target] = archive.read(names[member])
        else:
            with tarfile.open(fileobj=source, mode="r:gz") as archive:
                for member, target in members.items():
                    with archive.extractfile(member) as entry:
                        files[target] = entry.read()
    for target, data in files.items():
        path = ROOT / target
        path.parent.mkdir(parents=True, exist_ok=True)
        if not path.is_file() or path.read_bytes() != data:
            path.write_bytes(data)
    print(f"Restored {len(files)} files in {ROOT}")


if __name__ == "__main__":
    main()
