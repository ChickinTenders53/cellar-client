"""Runs inside soffice as a Python script macro (copied into the profile by lo_run_sodium.py). Loads the extension's
bundled libsodium through pane_ext.sodium from the unpacked .oxt, opens the synthetic grant and records from the
shared vectors, and writes a JSON report. Synthetic data only."""

import json
import os
import platform
import sys
import traceback


def run(*args):
    work = os.environ["PANE_WORK"]
    report = {"python": sys.version.split()[0], "machine": platform.machine()}
    try:
        sys.path.insert(0, os.environ["PANE_EXT"])
        from pane_ext import sodium, unseal

        vectors = os.environ["PANE_VECTORS"]
        s = sodium.get()  # default location: <ext>/vendor, found from the module's own path
        report["library"] = sodium.library_name()
        report["version"] = s._lib.sodium_version_string().decode()
        km = json.load(open(os.path.join(vectors, "key-model-v1.json"), encoding="utf-8"))
        scalar = bytearray.fromhex(km["grant"]["deviceScalarHex"])
        device = unseal.KeyPair(0, s.scalarmult_base(scalar), scalar)
        unlocked = unseal.open_grant(bytes.fromhex(km["grant"]["boxHex"]), device)
        report["grant_tenant_ok"] = unlocked.tenant == km["grant"]["tenant"]
        recs = json.load(open(os.path.join(vectors, "record-v1.json"), encoding="utf-8"))["records"]
        opened = [
            unseal.open_record(unlocked.keyring, bytes.fromhex(r["sealedHex"]), {"tenant": r["tenant"], "table": r["table"], "id": r["id"]}) == r["fields"]
            for r in recs
        ]
        report["records_ok"] = opened
        report["ok"] = report["grant_tenant_ok"] and all(opened)
    except Exception as err:  # noqa: BLE001
        report["ok"] = False
        report["error"] = getattr(err, "code", None) or type(err).__name__
        report["trace"] = traceback.format_exc()[-1500:]
    with open(os.path.join(work, "sodium-report.json"), "w") as f:
        json.dump(report, f)
    try:
        ctx = XSCRIPTCONTEXT.getComponentContext()  # noqa: F821  (provided by LibreOffice)
        ctx.getServiceManager().createInstanceWithContext("com.sun.star.frame.Desktop", ctx).terminate()
    except Exception:  # noqa: BLE001
        pass


g_exportedScripts = (run,)
