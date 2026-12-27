"""Restore pinned frontend dependencies and notices."""

import argparse
import hashlib
import io
from pathlib import Path
import tarfile
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parent
PACKAGES = [
    (
        "https://registry.npmjs.org/markdown-it/-/markdown-it-15.2.1.tgz",
        "0ee1e78ae8fd942ead73da8c17f47f56adc7380ded879debe22c6723a2468598",
        {
            "package/dist/browser/markdown-it.umd.min.js": "app/markdown-it.js",
            "package/LICENSE": "licenses/markdown-it.txt",
        },
    ),
    (
        "https://registry.npmjs.org/@xterm/addon-unicode11/-/addon-unicode11-0.9.0.tgz",
        "b665667792f916873fe946ba98cc98a1a742af08e163fb66e1c0809c120ca42e",
        {
            "package/lib/addon-unicode11.js": "app/addon-unicode11.js",
            "package/LICENSE": "licenses/addon-unicode11.txt",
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
