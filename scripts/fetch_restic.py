#!/usr/bin/env python3
"""Pre-seed the snapshot tool that Inspect's checkpointing needs.

Inspect downloads `restic` from GitHub on first use and verifies it against a checksum
shipped inside the inspect-ai package. On networks that intercept TLS for GitHub, Python
rejects the certificate and that download fails, while the system `curl` (which trusts
the system keychain) works. This script fetches the same file with curl, checks it
against the same checksum, and puts it where Inspect looks for it.

Run it with the project's interpreter:  .venv/bin/python scripts/fetch_restic.py
It is only needed for checkpoint/resume (`checkpoint_turns > 0`, the default).
"""
import bz2
import hashlib
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

from inspect_ai.util._restic import resolver


def main() -> int:
    platform = resolver._current_platform()
    version = resolver._version()
    target = resolver.cache_path(platform, version)
    if target.exists():
        print(f"already present: {target}")
        return 0
    if platform.startswith("windows_"):
        print("this helper handles the .bz2 archives of Linux and macOS only", file=sys.stderr)
        return 1
    name = resolver._archive_filename(version, platform)
    expected = resolver._extract_expected_hash(resolver._read_sha256sums(), name)
    url = resolver._archive_url(version, platform)
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        archive = Path(tmp) / name
        print(f"downloading {url}")
        subprocess.run(["curl", "-fL", "--max-time", "300", "-sS", "-o", str(archive), url], check=True)
        data = archive.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if digest != expected:
            print(f"checksum mismatch for {name}: got {digest}, inspect-ai expects {expected}", file=sys.stderr)
            return 1
        binary = Path(tmp) / "restic"
        binary.write_bytes(bz2.decompress(data))
        binary.chmod(binary.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        os.replace(binary, target)
    print(f"installed restic {version} for {platform} at {target} (checksum verified)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
