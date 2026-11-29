# Verifying a downloaded `.oxt`

Each release carries three files: `pane-libreoffice-<version>.oxt`, `release-manifest.json` and
`release-manifest.sigstore.json`. The manifest holds the SHA-256 of the `.oxt` and the commit it was built from.
The release workflow signs the manifest with Sigstore (keyless): the signature, and the certificate tying it to this
repository's release workflow, are recorded in the public Rekor transparency log. No key of ours is involved.

Set `REPO` to the public repository (`owner/name`), `TAG` to the release tag (for example `v0.1.0`), and
`VERSION` to the number in the file name. You need [`cosign`](https://github.com/sigstore/cosign) 2.x or later.

## 1. Check the manifest signature

```sh
cosign verify-blob release-manifest.json \
  --bundle release-manifest.sigstore.json \
  --certificate-identity "https://github.com/$REPO/.github/workflows/release.yml@refs/tags/$TAG" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

It must print `Verified OK`. This proves the manifest was produced by `release.yml` in `$REPO` at that tag, and that
the signature is in Rekor. Any other repository, workflow or tag gives a different identity and fails.

## 2. Check the `.oxt` against the manifest

```sh
shasum -a 256 "pane-libreoffice-$VERSION.oxt"        # Linux: sha256sum
grep -A3 '"name": "pane-libreoffice-'"$VERSION"'.oxt"' release-manifest.json
```

The two SHA-256 values must be equal. The manifest's `commit` is the public commit the build ran on.

## 3. Rebuild it yourself

The build is reproducible given the same Python and zlib. The `.oxt` is a zip, and deflate output depends on the zlib
build: a zlib-ng runtime (for example Fedora 40+ and other zlib-ng-compat distributions) gives different bytes from
the same sources. The manifest records what the release build used (`build_env.python`, `build_env.zlib`). Check yours:

```sh
python3 -c "import zlib;print(zlib.ZLIB_RUNTIME_VERSION)"   # must equal build_env.zlib in the manifest
```

If that matches a stock zlib, the rebuild below matches. If it does not, a different hash does not mean the release is
wrong; use a Python built against that stock zlib (for example the `python:3` container image).

```sh
git clone "https://github.com/$REPO" && cd "$(basename "$REPO")"
git checkout "$TAG"
git rev-parse HEAD                                    # must equal "commit" in the manifest
python3 apps/libreoffice-ext/scripts/build.py
shasum -a 256 apps/libreoffice-ext/dist/*.oxt         # must equal the manifest hash
```

## The bundled libsodium libraries

The `.oxt` carries libsodium 1.0.22 for Linux, macOS and Windows (`apps/libreoffice-ext/vendor/`). Their hashes are in
`vendor/manifest.json` and repeated in `release-manifest.json`. Each traces to a signed upstream artefact:

- **Windows DLL:** extracted from the upstream MSVC release, whose minisign signature `scripts/vendor_sodium.py`
  checks against the libsodium public key.
- **Linux:** built from the upstream tarball (minisign-checked the same way) in a digest-pinned container and
  committed. This release does not rebuild or check the Linux library: its hash is in the manifest, but nothing in the
  release workflow confirms it matches a fresh build.
- **macOS:** built from the same tarball. The release workflow rebuilds it on a GitHub-hosted runner and fails the
  release unless it is byte-identical to the vendored file. The bytes depend on the compiler, linker and SDK, which
  `vendor/manifest.json` records under `toolchain`. To repeat the check on a Mac you need that exact toolchain:
  `python3 apps/libreoffice-ext/scripts/vendor_sodium.py check-macos`. With a different one it stops with
  `TOOLCHAIN MISMATCH` instead of comparing bytes. The workflow pins that toolchain: the `macos-15` image with
  `/Applications/Xcode_16.4.app` selected (see `.github/workflows/release.yml`).

This verifies that the file you downloaded is the one the workflow built from the public source. It does not say the
source is free of bugs; read the source.
