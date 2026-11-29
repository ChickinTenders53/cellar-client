"""sodium.py opens libsodium by absolute path only (PRI-1249, T-SEAL-15).

Its own module, with no setUpModule: a loader that opened a bare name would fail every other module's setUpModule
before any of their tests ran, so the clause needs a test that does not depend on a loaded library to be reached.
"""

import os
import unittest
from unittest import mock

import support  # noqa: F401  (sets sys.path)

from pane_ext import sodium

VENDOR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "vendor")


class Loader(unittest.TestCase):
    def test_the_library_is_opened_by_absolute_path_never_a_bare_name(self):
        real = sodium.ctypes.CDLL
        opened = []

        def recorder(target, *args, **kwargs):
            if target is not None:  # is_quarantined opens the already-loaded libc with None on macOS: no search
                opened.append(target)
            return real(target, *args, **kwargs)

        with mock.patch.object(sodium.ctypes, "CDLL", recorder):
            sodium.Sodium(vendor_dir=VENDOR)
        self.assertEqual(len(opened), 1)
        self.assertTrue(os.path.isabs(opened[0]))
        self.assertEqual(opened[0], os.path.join(os.path.abspath(VENDOR), sodium.library_name()))


if __name__ == "__main__":
    unittest.main()
