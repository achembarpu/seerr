#!/bin/bash
# Stage a relocatable CPython and the pinned Apple Silicon decision runtime.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
destination="${1:?Usage: bundle-macos-decision.sh /path/to/Resources/runtime/decision}"
work=$(mktemp -d "${TMPDIR:-/tmp}/seerr-decision-build.XXXXXX")
trap 'rm -rf "$work"' EXIT

python_archive=cpython-3.12.16%2B20261201-aarch64-apple-darwin-install_only_stripped.tar.gz
python_hash=36a3944fac60849b70a557f7b3ae6bbe71ffd8776a903b836e9517067de83f65
curl --fail --location --retry 3 --output "$work/python.tar.gz" \
  "https://github.com/astral-sh/python-build-standalone/releases/download/20261201/$python_archive"
echo "$python_hash  $work/python.tar.gz" | shasum -a 256 -c -
mkdir -p "$destination"
tar -xzf "$work/python.tar.gz" -C "$destination"
cp "$root/native/macos/decision/worker.py" "$destination/"
python="$destination/python/bin/python3.12"
site="$destination/python/lib/python3.12/site-packages"
"$python" -IB -m pip --isolated install --no-index --no-deps --require-hashes \
  --only-binary=:all: --no-compile --no-cache-dir --disable-pip-version-check \
  --target "$site" -r "$root/native/macos/decision/requirements.txt"
"$python" -IB "$root/scripts/prepare-macos-decision-imports.py" "$site"
# These command line entry points reference the build workspace Python. Seerr
# invokes the relocatable interpreter directly and only imports the packages.
rm -rf "$site/bin"
