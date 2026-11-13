#!/usr/bin/env python3
"""Download and unpack the official 50-floor tower (h5mota game id "51").

The package is copyrighted game content. It is kept under vendor/ (gitignored)
and never committed. Usage:

    python3 scripts/fetch_tower.py            # download if missing, verify, extract
    python3 scripts/fetch_tower.py --force    # re-extract even if vendor/51 exists

The archive stores some file names in GBK without the UTF-8 flag, which the
stock `unzip` on macOS rejects, so extraction is done here. Executables and
shortcuts in the archive are not needed and are skipped.
"""
import argparse
import hashlib
import shutil
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VENDOR = ROOT / "vendor"
ZIP_PATH = VENDOR / "51.zip"
DEST = VENDOR / "51"
URL = "https://h5mota.com/games/51/51.zip"
# The site updates the tower in place; leaderboard scores are tied to a version.
# Pin the build this harness was validated against.
SHA256 = "15d4ace682538b7d991dee5aec6dedfdb399ce22df1ac033c6150b88278a449f"
SKIP_SUFFIXES = {".exe", ".url", ".bat", ".cmd", ".lnk"}


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def real_name(info: zipfile.ZipInfo) -> str:
    if info.flag_bits & 0x800:  # UTF-8 flag set
        return info.filename
    raw = info.filename.encode("cp437")
    for enc in ("utf-8", "gbk"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return info.filename


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--allow-other-build", action="store_true",
                    help="accept an archive whose checksum differs from the pinned build")
    args = ap.parse_args()

    VENDOR.mkdir(exist_ok=True)
    if not ZIP_PATH.exists():
        print(f"downloading {URL}")
        with urllib.request.urlopen(URL) as r, ZIP_PATH.open("wb") as f:
            shutil.copyfileobj(r, f)
    digest = sha256(ZIP_PATH)
    if digest != SHA256:
        msg = f"checksum mismatch: got {digest}, pinned {SHA256}"
        if not args.allow_other_build:
            print(msg + "\nthe tower was probably updated upstream; "
                  "re-validate the harness, then pass --allow-other-build", file=sys.stderr)
            return 1
        print("warning: " + msg, file=sys.stderr)

    if DEST.exists():
        if not args.force:
            print(f"{DEST} already exists (use --force to re-extract)")
            return 0
        shutil.rmtree(DEST)

    n = skipped = 0
    with zipfile.ZipFile(ZIP_PATH) as z:
        for info in z.infolist():
            name = real_name(info)
            parts = Path(name).parts
            if not parts or parts[0] != "51" or ".." in parts or Path(name).is_absolute():
                raise SystemExit(f"unexpected path in archive: {name!r}")
            target = VENDOR.joinpath(*parts)
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            if target.suffix.lower() in SKIP_SUFFIXES:
                skipped += 1
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst)
            n += 1
    print(f"extracted {n} files to {DEST} (skipped {skipped} executables/shortcuts)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
