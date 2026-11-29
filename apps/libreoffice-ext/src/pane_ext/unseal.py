"""The device side of the key model, for the LibreOffice extension (PRI-955). A Python port of the parts of
@pane/unseal and @pane/seal/format that an enrolled device needs: make a device key pair, compute the safety
code, open a device grant, open a sealed record. It matches them byte for byte (packages/unseal/vectors/).

Deliberately absent: approving another device, recovery codes and blobs, proof-of-possession answers, and
anything that seals. This device only opens.

Every primitive is a libsodium call through pane_ext.sodium; there is no cipher or random source of our own.
Every failure raises UnsealError with a code only, never ciphertext or a field value, and a failed open
returns nothing: the plaintext buffers are wiped before the error leaves.

Zeroing, honestly: secrets we own are bytearrays and are wiped with sodium_memzero (KeyPair.wipe,
Unlocked.wipe, and the intermediate buffers here). Python cannot wipe everything. The base64 strings and the
JSON text a grant is parsed from are immutable str/bytes objects the interpreter may copy, and decrypted
record fields become ordinary str values. Wiping narrows the window; it does not close it.
"""

import base64
import binascii
import json
import math
import re

from . import bip39
from .sodium import PUBLICKEYBYTES, SECRETKEYBYTES, SodiumError, get as get_sodium

FORMAT_V1 = 0x01
HEADER_BYTES = 3
PAD_BLOCK = 64
MAX_TSK_VERSION = 0xFFFF
SAFETY_CODE_WORDS = 8  # 88 bits; the TypeScript implementation is the reference (the ticket text said 6)
SAFETY_CODE_BYTES = 11
SAFETY_DOMAIN = b"pane-safety-v1"

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
_TABLE = re.compile(r"^[a-z][a-z0-9_]{0,62}\Z")
_RECORD_KEYS = ["f", "id", "table", "tenant", "v"]


class UnsealError(Exception):
    """`code` is one of unknown_format, unknown_key_version, open_failed, context_mismatch, bad_context,
    bad_grant, crypto_unavailable. Nothing else is carried."""

    def __init__(self, code):
        Exception.__init__(self, code)
        self.code = code


class KeyPair:
    """version, public (bytes) and private (bytearray, wipe() zeroes it)."""

    def __init__(self, version, public, private):
        self.version = version
        self.public = public
        self.private = private

    def wipe(self):
        _sodium().memzero(self.private)


class Unlocked:
    """What a device learns from its grant: the tenant and its key history, keyed by TSK version."""

    def __init__(self, tenant, keyring):
        self.tenant = tenant
        self.keyring = keyring

    def wipe(self):
        for k in self.keyring.values():
            k.wipe()


def _sodium():
    try:
        return get_sodium()
    except SodiumError:
        raise UnsealError("crypto_unavailable")


def _is_int(v):
    return not isinstance(v, bool) and (isinstance(v, int) or (isinstance(v, float) and v.is_integer()))


def is_uuid(s):
    return isinstance(s, str) and _UUID.match(s) is not None


def is_valid_tsk_version(v):
    return _is_int(v) and 1 <= v <= MAX_TSK_VERSION


def uuid_bytes(uuid):
    if not is_uuid(uuid):
        raise UnsealError("bad_context")
    return bytes.fromhex(uuid.replace("-", ""))


def _reject_constant(name):
    raise ValueError(name)  # JSON.parse refuses NaN and Infinity; so do we


def _parse_json(text):
    try:
        return json.loads(text, parse_constant=_reject_constant)
    except RecursionError:  # a deeply nested body: Python raises it where JS's parser has its own limit; either way a refusal
        raise ValueError("nested too deeply")


def generate_keypair(version=0):
    """A fresh X25519 device key pair from libsodium's CSPRNG. Version 0 means a device key, not a TSK."""
    pub, sec = _sodium().box_keypair()
    return KeyPair(version, pub, sec)


def _is_pair(public, private):
    s = _sodium()
    if not isinstance(public, bytes) or not isinstance(private, (bytes, bytearray)):
        return False
    if len(public) != PUBLICKEYBYTES or len(private) != SECRETKEYBYTES:
        return False
    return s.memcmp(s.scalarmult_base(private), public)


def safety_code(tenant_id, device_pub):
    """The 8 words both screens show for a device key: BLAKE2b-256("pane-safety-v1" || tenant uuid bytes ||
    device public key), the first 88 bits as 8 11-bit indices into the BIP-39 English list."""
    if not is_uuid(tenant_id):
        raise UnsealError("bad_context")
    if not isinstance(device_pub, bytes) or len(device_pub) != PUBLICKEYBYTES:
        raise UnsealError("bad_grant")
    digest = _sodium().generichash(SAFETY_DOMAIN + uuid_bytes(tenant_id) + device_pub, 32)
    return _bits_to_words(digest[:SAFETY_CODE_BYTES], SAFETY_CODE_WORDS)


def _bits_to_words(data, count):
    if len(data) * 8 < count * 11:
        raise ValueError("not enough bits")
    words = []
    for w in range(count):
        index = 0
        for b in range(11):
            bit = w * 11 + b
            index = (index << 1) | ((data[bit >> 3] >> (7 - (bit & 7))) & 1)
        words.append(bip39.WORDLIST[index])
    return words


def _b64_decode(s):
    if not isinstance(s, str):
        raise ValueError("not a string")
    return base64.b64decode(s.encode("ascii"), validate=True)  # standard alphabet, padded: sodium's ORIGINAL variant


def _parse_grant_body(plain):
    """Refuses a body that is not v1, names no valid tenant, repeats a version, or carries a key pair whose
    public key is not the one its private key derives (a planted pair)."""
    ring = {}
    try:
        body = _parse_json(plain.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise UnsealError("bad_grant")
    try:
        if not isinstance(body, dict) or body.get("v") != 1 or isinstance(body.get("v"), bool):
            raise UnsealError("bad_grant")
        tenant, keys = body.get("tenant"), body.get("keys")
        if not is_uuid(tenant) or not isinstance(keys, list) or not keys:
            raise UnsealError("bad_grant")
        for k in keys:
            if not isinstance(k, dict) or not is_valid_tsk_version(k.get("version")) or int(k["version"]) in ring:
                raise UnsealError("bad_grant")
            try:
                public, private = _b64_decode(k.get("pub")), bytearray(_b64_decode(k.get("priv")))
            except (ValueError, binascii.Error, UnicodeEncodeError):
                raise UnsealError("bad_grant")
            pair = KeyPair(int(k["version"]), public, private)
            ring[pair.version] = pair  # registered first so a failure below wipes it
            if not _is_pair(public, private):
                raise UnsealError("bad_grant")
        return Unlocked(tenant, ring)
    except BaseException:
        for k in ring.values():
            k.wipe()
        raise


def open_grant(grant, device):
    """Open this device's grant. Raises UnsealError(bad_grant) for anything that is not a well-formed grant
    sealed to `device`; crypto_unavailable if libsodium cannot be loaded."""
    s = _sodium()
    if not _is_pair(device.public, device.private):
        raise UnsealError("bad_grant")
    if not isinstance(grant, bytes):
        raise UnsealError("bad_grant")
    plain = s.box_seal_open(grant, device.public, device.private)
    if plain is None:
        raise UnsealError("bad_grant")
    try:
        return _parse_grant_body(plain)
    finally:
        s.memzero(plain)


def _is_valid_context(ctx):
    return (
        isinstance(ctx, dict)
        and is_uuid(ctx.get("tenant"))
        and is_uuid(ctx.get("id"))
        and isinstance(ctx.get("table"), str)
        and _TABLE.match(ctx["table"]) is not None
    )


def _is_valid_fields(fields):
    if not isinstance(fields, dict):
        return False
    for v in fields.values():
        if v is None or isinstance(v, (str, bool)):
            continue
        if isinstance(v, (int, float)):
            try:
                if math.isfinite(v):
                    continue
            except OverflowError:  # an integer too large for a float: JS reads it as Infinity and refuses it
                pass
        return False
    return True


def open_record(keyring, sealed, expected):
    """Open one sealed row fetched as `expected` ({"tenant", "table", "id"}); returns its fields as a dict.
    Fails closed on an unknown format or key version, any tampering, or a record whose bound context is not
    `expected`. `keyring` maps TSK version to KeyPair (Unlocked.keyring)."""
    s = _sodium()
    if not _is_valid_context(expected):
        raise UnsealError("bad_context")
    if not isinstance(sealed, bytes) or len(sealed) <= HEADER_BYTES or sealed[0] != FORMAT_V1:
        raise UnsealError("unknown_format")
    version = (sealed[1] << 8) | sealed[2]
    if not is_valid_tsk_version(version):
        raise UnsealError("unknown_format")
    key = keyring.get(version)
    if key is None:
        raise UnsealError("unknown_key_version")

    padded = s.box_seal_open(sealed[HEADER_BYTES:], key.public, key.private)
    if padded is None:
        raise UnsealError("open_failed")
    try:
        n = s.unpad(padded, PAD_BLOCK)
        if n is None:
            raise UnsealError("open_failed")
        message = padded[:n]
        try:
            parsed = _parse_json(message.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise UnsealError("open_failed")
        finally:
            s.memzero(message)
    finally:
        s.memzero(padded)
    try:
        if not isinstance(parsed, dict) or sorted(parsed) != _RECORD_KEYS or isinstance(parsed["v"], bool) or parsed["v"] != 1:
            raise UnsealError("open_failed")
        if parsed["tenant"] != expected["tenant"] or parsed["table"] != expected["table"] or parsed["id"] != expected["id"]:
            raise UnsealError("context_mismatch")
        if not _is_valid_fields(parsed["f"]):
            raise UnsealError("open_failed")
    except UnsealError:
        raise
    except Exception:  # anything unforeseen in a decoded body is a failed open, never a raw exception
        raise UnsealError("open_failed")
    return parsed["f"]
