"""TLS for LibreOffice's bundled Python (SECURITY.md section 20.9).

The bundled Python may have no CA store on some platforms, which is the known HTTPS problem. The answer is the
default context, plus the CA bundle shipped inside the .oxt when that context holds no CA certificates.
Verification is never turned off, by constant, by context factory or by toggle. scripts/lint.py enforces it.
"""

from __future__ import annotations

import os
import ssl
from typing import Callable, Optional

BUNDLE_NAME = "ca-bundle.crt"


def bundle_path(extension_dir: str) -> str:
    return os.path.join(extension_dir, "ca", BUNDLE_NAME)


def make_context(
    ca_bundle: Optional[str],
    create_default: Callable[[], ssl.SSLContext] = ssl.create_default_context,
) -> ssl.SSLContext:
    ctx = create_default()
    if ctx.cert_store_stats().get("x509_ca", 0) == 0:
        if ca_bundle is None or not os.path.isfile(ca_bundle):
            raise ssl.SSLError("no CA certificates available to verify the server")
        ctx.load_verify_locations(cafile=ca_bundle)
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx
