#!/bin/sh
# Re-pin the CA fallback bundle (SECURITY.md section 20.9) from the current certifi release. Run with each release.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
venv=$(mktemp -d)
python3 -m venv "$venv"
"$venv/bin/pip" install -q --upgrade certifi
"$venv/bin/python" - "$here/ca" <<'PY'
import hashlib, importlib.metadata, shutil, sys
import certifi
dest = sys.argv[1]
shutil.copy(certifi.where(), dest + "/ca-bundle.crt")
digest = hashlib.sha256(open(dest + "/ca-bundle.crt", "rb").read()).hexdigest()
version = importlib.metadata.version("certifi")
open(dest + "/SOURCE.txt", "w").write(
    "certifi %s (Mozilla CA bundle), cacert.pem copied unmodified.\nsha256 %s\nRefresh with each release: scripts/refresh-ca.sh\n" % (version, digest)
)
print("certifi", version, digest)
PY
rm -rf "$venv"
