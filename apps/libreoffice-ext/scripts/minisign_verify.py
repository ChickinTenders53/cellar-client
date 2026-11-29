#!/usr/bin/env python3
"""Verifies a minisign signature (Ed25519, "ED" prehashed with BLAKE2b-512) with the stdlib only.

Build-time only: it checks the libsodium release artefacts in scripts/vendor_sodium.py against the
upstream public key. It is the RFC 8032 section 6 reference verification, so it is slow and not
constant time, which does not matter: it handles public data. It is never shipped in the .oxt.
"""

import base64
import hashlib
import sys

P = 2**255 - 19
L = 2**252 + 27742317777372353535851937790883648493
D = -121665 * pow(121666, P - 2, P) % P
I = pow(2, (P - 1) // 4, P)


def _recover_x(y, sign):
    xx = (y * y - 1) * pow(D * y * y + 1, P - 2, P) % P
    x = pow(xx, (P + 3) // 8, P)
    if (x * x - xx) % P:
        x = x * I % P
    if (x * x - xx) % P:
        return None
    if x & 1 != sign:
        x = P - x
    return x


def _add(a, b):
    (x1, y1, z1, t1), (x2, y2, z2, t2) = a, b
    aa, bb = (y1 - x1) * (y2 - x2) % P, (y1 + x1) * (y2 + x2) % P
    cc, dd = 2 * t1 * t2 * D % P, 2 * z1 * z2 % P
    e, f, g, h = bb - aa, dd - cc, dd + cc, bb + aa
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def _mul(s, pt):
    q, r = (0, 1, 1, 0), pt
    while s:
        if s & 1:
            q = _add(q, r)
        r = _add(r, r)
        s >>= 1
    return q


def _decode(b):
    n = int.from_bytes(b, "little")
    y, sign = n & ((1 << 255) - 1), n >> 255
    if y >= P:
        return None
    x = _recover_x(y, sign)
    return None if x is None else (x, y, 1, x * y % P)


def _eq(a, b):
    return (a[0] * b[2] - b[0] * a[2]) % P == 0 and (a[1] * b[2] - b[1] * a[2]) % P == 0


_GY = 4 * pow(5, P - 2, P) % P
_B = (_recover_x(_GY, 0), _GY, 1, _recover_x(_GY, 0) * _GY % P)


def ed25519_verify(pub, msg, sig):
    if len(pub) != 32 or len(sig) != 64:
        return False
    a, r = _decode(pub), _decode(sig[:32])
    s = int.from_bytes(sig[32:], "little")
    if a is None or r is None or s >= L:
        return False
    h = int.from_bytes(hashlib.sha512(sig[:32] + pub + msg).digest(), "little") % L
    return _eq(_mul(s, _B), _add(r, _mul(h, a)))


def verify(pubkey_b64, sig_text, data):
    """True only for a valid prehashed ("ED") signature by the key; anything else is False."""
    pub = base64.b64decode(pubkey_b64)
    lines = sig_text.splitlines()
    sig = base64.b64decode(lines[1])
    if len(pub) != 42 or pub[:2] != b"Ed" or len(sig) != 74 or sig[:2] != b"ED" or pub[2:10] != sig[2:10]:
        return False
    return ed25519_verify(pub[10:], hashlib.blake2b(data).digest(), sig[10:])


if __name__ == "__main__":
    ok = verify(sys.argv[1], open(sys.argv[3], encoding="utf-8").read(), open(sys.argv[2], "rb").read())
    print("signature ok" if ok else "SIGNATURE INVALID")
    sys.exit(0 if ok else 1)
