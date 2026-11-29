#!/usr/bin/env python3
"""PRI-959: install the built .oxt into a throwaway LibreOffice profile with `unopkg add`, run e2e_macro.py inside
headless soffice, and print its report. Also checks the shipped .oxt carries no test hook.
Usage: python3 tests/e2e/run.py [path.oxt]      PANE_OUT=<dir> copies report.json and py-written.json there.
PANE_UNPACK=1 unpacks the .oxt instead of installing it (macOS, where unopkg could not register the component)."""

import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
TESTS = os.path.dirname(HERE)
EXT = os.path.dirname(TESTS)
sys.path.insert(0, TESTS)
from support import TestPki, seed_save_passwords  # noqa: E402

# Strings that only the test harness defines. None may appear anywhere in the shipped extension.
HARNESS_MARKERS = (b"MemoryKeychain", b"PANE_E2E", b"PANE_TESTS", b"host_mock", b"e2e_macro", b"sealed-v1", b"PANE_FAKE_PASSWORDS")


def check_oxt_has_no_hook(oxt):
    """The keychain backend can be swapped only by patching code in a test process. Prove the .oxt has no switch."""
    with zipfile.ZipFile(oxt) as z:
        names = z.namelist()
        assert not any(n.startswith("tests/") or "/tests/" in n or n.endswith("e2e_macro.py") for n in names), names
        for n in names:
            data = z.read(n)
            for marker in HARNESS_MARKERS:
                assert marker not in data, "%s contains the harness marker %r" % (n, marker)
        keychain = z.read("pane_ext/keychain.py") if "pane_ext/keychain.py" in names else z.read(next(n for n in names if n.endswith("pane_ext/keychain.py")))
        assert b"os.environ" not in keychain and b"getenv" not in keychain, "keychain.py reads the environment"
    return len(names)


def main():
    oxt = sys.argv[1] if len(sys.argv) > 1 else sorted(glob.glob(os.path.join(EXT, "dist", "*.oxt")))[-1]
    report = {"oxt": os.path.basename(oxt), "oxt_members_checked_for_test_hook": check_oxt_has_no_hook(oxt)}
    work = tempfile.mkdtemp(prefix="pane-e2e-")
    profile = work + "/profile"
    os.makedirs(work + "/pki")
    pki = TestPki(work + "/pki")
    env = dict(os.environ, SSL_CERT_FILE=pki.ca, PANE_WORK=work, PANE_TESTS=TESTS, PYTHONDONTWRITEBYTECODE="1")
    ui = "-env:UserInstallation=file://" + profile
    try:
        # A first launch makes the profile (and registrymodifications.xcu) that seed_save_passwords edits.
        if os.environ.get("PANE_UNPACK"):
            ext = work + "/ext"
            zipfile.ZipFile(oxt).extractall(ext)
            env["PANE_EXT"] = ext
        else:
            subprocess.run(["unopkg", "add", "--suppress-license", ui, oxt], check=True, env=env, timeout=300)
            listing = subprocess.run(["unopkg", "list", ui], capture_output=True, text=True, env=env, timeout=120).stdout
            assert "com.privatefinance.pane" in listing, listing
            report["unopkg_listed"] = True
        if not os.path.exists(profile + "/user/registrymodifications.xcu"):
            subprocess.run(["soffice", "--headless", "--invisible", "--norestore", "--nologo", ui, "--terminate_after_init"], env=env, timeout=300, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        seed_save_passwords(profile)
        scripts = profile + "/user/Scripts/python"
        os.makedirs(scripts, exist_ok=True)
        shutil.copy(os.path.join(HERE, "e2e_macro.py"), scripts)
        subprocess.run(
            [os.environ.get("SOFFICE", "soffice"), "--headless", "--invisible", "--norestore", "--nologo", ui,
             "vnd.sun.star.script:e2e_macro.py$run?language=Python&location=user"],
            env=env, timeout=600, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        path = os.path.join(work, "report.json")
        inner = json.load(open(path)) if os.path.exists(path) else {"ok": False, "trace": "the macro wrote no report"}
        report["macro"] = inner
        out = os.environ.get("PANE_OUT")
        if out:
            os.makedirs(out, exist_ok=True)
            for name in ("py-written.json",):
                if os.path.exists(os.path.join(work, name)):
                    shutil.copy(os.path.join(work, name), out)
        print(json.dumps(report, indent=2))
        if not inner.get("ok"):
            sys.exit(1)
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
