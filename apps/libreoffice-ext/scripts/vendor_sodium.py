#!/usr/bin/env python3
"""Produces vendor/ (the libsodium shared libraries the .oxt bundles) and vendor/manifest.json.

    python3 scripts/vendor_sodium.py windows   # extracts the DLL from the official MSVC release
    python3 scripts/vendor_sodium.py macos     # builds arm64 + x86_64 from the tarball, joins them with lipo (macOS only)
    python3 scripts/vendor_sodium.py linux     # builds from the tarball (Linux x86_64 only)
    python3 scripts/vendor_sodium.py check-macos [--vendored PATH] [--rebuilt PATH]
        # rebuilds the macOS library from the signed tarball and exits 1 unless it is byte-identical to the vendored one
        # (PRI-1755). --rebuilt names a cache: reused if present, written if not, so a second check needs no rebuild.

Every input is downloaded from download.libsodium.org and checked against the upstream minisign public key
(scripts/minisign_verify.py) before it is read. Nothing else is trusted. The produced binaries are committed;
vendor/manifest.json records their SHA-256 and the SHA-256 of the signed upstream artefact each came from, and
build.py refuses to package a vendor/ file that no longer matches the manifest.
"""

import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import tempfile
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import minisign_verify  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VENDOR = os.path.join(ROOT, "vendor")
LOCK = os.path.join(VENDOR, "manifest.json")

VERSION = "1.0.22"
BASE = "https://download.libsodium.org/libsodium/releases/"
# Upstream's minisign PUBLIC key (https://doc.libsodium.org/installation), published for exactly this check.
# Not a secret; the gitleaks generic-api-key rule matches its shape, so this one line is waived inline (PRI-955 PR #263).
PUBKEY = "RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3"  # gitleaks:allow
TARBALL = "libsodium-%s.tar.gz" % VERSION
MSVC = "libsodium-%s-stable-msvc.zip" % VERSION
DLL_IN_ZIP = "libsodium/x64/Release/v143/dynamic/libsodium.dll"

OUT = {
    "windows": "libsodium-win-x64.dll",
    "macos": "libsodium-macos-universal.dylib",
    "linux": "libsodium-linux-x86_64.so",
}


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def fetch(name, work):
    """(path, sha256) of the signed artefact, after the minisign check. Exits if the signature does not verify."""

    def get(url):
        with urllib.request.urlopen(url, timeout=120) as r:
            return r.read()

    data, sig = get(BASE + name), get(BASE + name + ".minisig").decode("utf-8")
    if not minisign_verify.verify(PUBKEY, sig, data):
        raise SystemExit("%s: minisign signature does not verify; refusing to use it" % name)
    path = os.path.join(work, name)
    with open(path, "wb") as f:
        f.write(data)
    return path, sha256(data)


def run(cmd, cwd, env=None):
    subprocess.run(cmd, cwd=cwd, env=env, check=True, stdout=subprocess.DEVNULL)


def windows(work):
    import zipfile

    path, src = fetch(MSVC, work)
    with zipfile.ZipFile(path) as z:
        return z.read(DLL_IN_ZIP), MSVC, src


def build_unix(work, arch=None):
    path, src = fetch(TARBALL, work)
    srcdir = os.path.join(work, "libsodium-%s" % VERSION)
    if not os.path.isdir(srcdir):
        run(["tar", "xzf", path, "-C", work], work)
    build = os.path.join(work, "build-%s" % (arch or "native"))
    os.makedirs(build)
    env = dict(os.environ)
    cmd = [os.path.join(srcdir, "configure"), "--disable-static", "--enable-shared", "--disable-dependency-tracking"]
    if arch:
        env["CFLAGS"] = "-O2 -arch %s -mmacosx-version-min=11.0" % arch
        env["LDFLAGS"] = "-arch %s" % arch
        cmd.append("--host=%s-apple-darwin" % ("aarch64" if arch == "arm64" else arch))
    run(cmd, build, env)
    run(["make", "-j2"], build, env)
    libs = os.path.join(build, "src", "libsodium", ".libs")
    real = [n for n in sorted(os.listdir(libs)) if re.fullmatch(r"libsodium\.(?:so\.\d+\.\d+\.\d+|\d+\.dylib)", n) and not os.path.islink(os.path.join(libs, n))]
    if len(real) != 1:
        raise SystemExit("expected one built shared library, found %s" % real)
    return os.path.join(libs, real[0]), TARBALL, src


def macos(work):
    if sys.platform != "darwin":
        raise SystemExit("the macOS library is built on macOS")
    thin = []
    for arch in ("arm64", "x86_64"):
        lib, name, src = build_unix(work, arch)
        thin.append(lib)
    universal = os.path.join(work, "libsodium-universal.dylib")
    run(["lipo", "-create", *thin, "-output", universal], work)
    # An absolute build-dir install name would point at this machine; we load by path and never need it.
    run(["install_name_tool", "-id", "@loader_path/%s" % OUT["macos"], universal], work)
    run(["strip", "-x", universal], work)
    # install_name_tool and strip invalidate the linker's ad-hoc signature, and arm64 macOS refuses an unsigned arm64 slice.
    # An ad-hoc signature needs no identity or account; it is not the Developer ID signing deferred to PRI-972.
    run(["codesign", "--force", "--sign", "-", universal], work)
    with open(universal, "rb") as f:
        return f.read(), name, src


def linux(work):
    if not (sys.platform.startswith("linux") and platform.machine() in ("x86_64", "AMD64")):
        raise SystemExit("the Linux library is built on Linux x86_64")
    lib, name, src = build_unix(work)
    run(["strip", "--strip-unneeded", lib], work)
    with open(lib, "rb") as f:
        return f.read(), name, src


def toolchain():
    """The macOS toolchain that decides the bytes: clang, ld and SDK version lines."""

    def first(cmd):
        r = subprocess.run(cmd, capture_output=True, text=True)
        return (r.stdout or r.stderr).strip().splitlines()[0] if (r.stdout or r.stderr).strip() else ""

    return {"clang": first(["clang", "--version"]), "ld": first(["ld", "-v"]), "sdk": first(["xcrun", "--show-sdk-version"])}


def check_macos(vendored, rebuilt_path=None):
    """0 if the vendored macOS library equals a fresh rebuild from the minisign-verified tarball, else 1.
    A different clang/ld/SDK gives different bytes, so the live toolchain is compared with the recorded one first."""
    entry = json.load(open(LOCK, encoding="utf-8"))["files"][OUT["macos"]]
    have_tc = toolchain()
    if entry.get("toolchain") != have_tc:
        print("TOOLCHAIN MISMATCH: expected %s, have %s" % (json.dumps(entry.get("toolchain"), sort_keys=True), json.dumps(have_tc, sort_keys=True)), file=sys.stderr)
        return 1
    if rebuilt_path and os.path.exists(rebuilt_path):
        rebuilt = open(rebuilt_path, "rb").read()
    else:
        with tempfile.TemporaryDirectory() as work:
            rebuilt, _, _ = macos(work)
        if rebuilt_path:
            with open(rebuilt_path, "wb") as f:
                f.write(rebuilt)
    have = open(vendored, "rb").read()
    want = json.load(open(LOCK, encoding="utf-8"))["files"][OUT["macos"]]["sha256"]
    print("rebuilt  %s\nvendored %s\nmanifest %s" % (sha256(rebuilt), sha256(have), want))
    if have != rebuilt or sha256(have) != want:
        print("MISMATCH: the vendored macOS libsodium is not what the pinned upstream tarball builds to", file=sys.stderr)
        return 1
    print("OK: vendored macOS libsodium matches a rebuild from the signed upstream tarball")
    return 0


def main(argv):
    if argv[1:2] == ["check-macos"]:
        opts = dict(zip(argv[2::2], argv[3::2]))
        if len(argv) % 2 or set(opts) - {"--vendored", "--rebuilt"}:
            print(__doc__)
            return 2
        return check_macos(opts.get("--vendored", os.path.join(VENDOR, OUT["macos"])), opts.get("--rebuilt"))
    if len(argv) != 2 or argv[1] not in OUT:
        print(__doc__)
        return 2
    target = argv[1]
    os.makedirs(VENDOR, exist_ok=True)
    with tempfile.TemporaryDirectory() as work:
        data, source_name, source_sha = {"windows": windows, "macos": macos, "linux": linux}[target](work)
    with open(os.path.join(VENDOR, OUT[target]), "wb") as f:
        f.write(data)
    lock = {"libsodium": VERSION, "files": {}}
    if os.path.exists(LOCK):
        with open(LOCK, encoding="utf-8") as f:
            lock = json.load(f)
    lock["libsodium"] = VERSION
    lock["files"][OUT[target]] = {"sha256": sha256(data), "from": source_name, "from_sha256": source_sha}
    if target == "macos":  # the bytes depend on the compiler, linker and SDK, so they are part of the record (PRI-1755)
        lock["files"][OUT[target]]["toolchain"] = toolchain()
    if os.environ.get("PANE_BUILD_IMAGE"):  # set by scripts/heavy/lo-sodium-linux.sh: the digest-pinned builder
        lock["files"][OUT[target]]["builder"] = os.environ["PANE_BUILD_IMAGE"]
    lock["files"] = dict(sorted(lock["files"].items()))
    with open(LOCK, "w", encoding="utf-8") as f:
        json.dump(lock, f, indent=2, sort_keys=True)
        f.write("\n")
    print("%s %d bytes sha256 %s" % (OUT[target], len(data), sha256(data)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
