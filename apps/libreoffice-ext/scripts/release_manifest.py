#!/usr/bin/env python3
"""Writes release-manifest.json for a built .oxt (PRI-1755, OSS A4).

    python3 scripts/release_manifest.py --oxt dist/pane-libreoffice-X.oxt --tag vX --commit <sha> --out release-manifest.json

The manifest is what the release workflow signs (Sigstore, keyless). It holds no timestamp, so the same inputs give the
same bytes. The vendored libsodium hashes are copied from vendor/manifest.json so a verifier sees what the .oxt carries.
"""

import argparse
import hashlib
import json
import os
import platform
import re
import sys
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def build_manifest(oxt_path, tag, commit):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise SystemExit("--commit must be a full 40-hex commit sha")
    data = open(oxt_path, "rb").read()
    vendor = json.load(open(os.path.join(ROOT, "vendor", "manifest.json"), encoding="utf-8"))
    return {
        "schema": 1,
        "tag": tag,
        "commit": commit,
        "artifacts": [{"name": os.path.basename(oxt_path), "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}],
        # deflate output depends on the zlib build (zlib-ng gives different bytes), so a rebuild must use this zlib
        "build_env": {"python": platform.python_version(), "zlib": zlib.ZLIB_RUNTIME_VERSION},
        "libsodium": {"version": vendor["libsodium"], "files": {n: e["sha256"] for n, e in sorted(vendor["files"].items())}},
    }


def main(argv):
    p = argparse.ArgumentParser()
    p.add_argument("--oxt", required=True)
    p.add_argument("--tag", required=True)
    p.add_argument("--commit", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args(argv)
    m = build_manifest(a.oxt, a.tag, a.commit)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(m, f, indent=2, sort_keys=True)
        f.write("\n")
    print("%s %s" % (m["artifacts"][0]["sha256"], m["artifacts"][0]["name"]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
