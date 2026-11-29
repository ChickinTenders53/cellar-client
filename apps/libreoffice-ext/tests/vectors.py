"""The committed cross-language vectors (packages/unseal/vectors/sealed-v1.json, key-model-v1.json), loaded once.
Sealed by the TypeScript packages and framed by the API's encoders; the Python extension only reads them. Synthetic."""

import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
EXT = os.path.dirname(HERE)
VECTORS = os.path.join(os.path.dirname(os.path.dirname(EXT)), "packages", "unseal", "vectors")


def _load(name):
    with open(os.path.join(VECTORS, name), encoding="utf-8") as f:
        return json.load(f)


KEY_MODEL = _load("key-model-v1.json")
SEALED = _load("sealed-v1.json")
TENANT = SEALED["tenant"]
GRANT = bytes.fromhex(KEY_MODEL["grant"]["boxHex"])
DEVICE_SCALAR = KEY_MODEL["grant"]["deviceScalarHex"]
