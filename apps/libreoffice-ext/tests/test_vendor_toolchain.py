"""check-macos refuses to build under a toolchain other than the recorded one (PRI-1755).

A different clang/ld/SDK gives different bytes, so a byte MISMATCH there would be misleading: the check must say
TOOLCHAIN MISMATCH, and must not spend a build on it.
"""

import contextlib
import importlib.util
import io
import os
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location("vendor_sodium", os.path.join(os.path.dirname(HERE), "scripts", "vendor_sodium.py"))
vendor_sodium = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(vendor_sodium)


class ToolchainGate(unittest.TestCase):
    def test_a_different_toolchain_returns_1_with_toolchain_mismatch_and_does_not_build(self):
        other = {"clang": "Apple clang version 15.0.0 (clang-1500.3.9.4)", "ld": "ld-1053.12", "sdk": "14.5"}
        err = io.StringIO()
        with mock.patch.object(vendor_sodium, "toolchain", return_value=other), mock.patch.object(vendor_sodium, "macos") as build:
            with contextlib.redirect_stderr(err):
                rc = vendor_sodium.check_macos(os.path.join(vendor_sodium.VENDOR, vendor_sodium.OUT["macos"]))
        self.assertEqual(rc, 1)
        self.assertIn("TOOLCHAIN MISMATCH", err.getvalue())
        build.assert_not_called()

    def test_the_vendored_entry_records_a_toolchain(self):
        import json

        entry = json.load(open(vendor_sodium.LOCK, encoding="utf-8"))["files"][vendor_sodium.OUT["macos"]]
        self.assertEqual(set(entry["toolchain"]), {"clang", "ld", "sdk"})


if __name__ == "__main__":
    unittest.main()
