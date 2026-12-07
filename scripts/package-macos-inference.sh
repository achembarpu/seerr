#!/bin/bash
# Package the macOS model processes without a Seerr web server or UI assets.
set -euo pipefail

if [[ $# != 2 ]]; then
  echo 'Usage: package-macos-inference.sh /path/to/Seerr.app /path/to/inference.tar.gz' >&2
  exit 1
fi
resources="$1/Contents/Resources"
output="$2"
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/seerr-inference-package.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
commit=$(git -C "$root" rev-parse --verify HEAD)
if [[ -n $(git -C "$root" status --porcelain --untracked-files=no) ]]; then
  echo 'Build the inference helper from a clean commit.' >&2
  exit 1
fi
codesign --verify --deep --strict "$1"
cmp "$resources/runtime/decision/worker.py" "$root/native/macos/decision/worker.py"

cd "$root"
pnpm build:server
mkdir -p "$work/runtime" "$work/app/dist/lib" "$work/app/dist/utils"
ditto "$resources/runtime/decision" "$work/runtime/decision"
cp "$resources/runtime/"{node,llama-server} "$work/runtime/"
cp dist/smartSearchInference.js "$work/app/dist/"
cp dist/utils/appDataVolume.js "$work/app/dist/utils/"
mkdir "$work/app/dist/lib/smartSearch"
cp dist/lib/smartSearch/{decisionEngine,embeddingModel,engine,hostInference,modelVerification}.js \
  "$work/app/dist/lib/smartSearch/"
printf '%s\n' "$commit" > "$work/BUILD_COMMIT"

# Copy the HTTP client's locked production dependencies as resolved by pnpm.
node - "$work/app" <<'NODE'
const { cpSync, existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

function manifest(name, from) {
  let directory = path.dirname(require.resolve(name, { paths: [from] }));
  for (;;) {
    const file = path.join(directory, 'package.json');
    if (existsSync(file)) {
      const pkg = JSON.parse(readFileSync(file, 'utf8'));
      if (pkg.name === name) return { directory, pkg };
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`Missing package manifest for ${name}`);
    directory = parent;
  }
}

function copy(name, from, to) {
  const { directory, pkg } = manifest(name, from);
  const target = path.join(to, 'node_modules', name);
  cpSync(directory, target, {
    recursive: true,
    filter: (file) => file !== path.join(directory, 'node_modules'),
  });
  for (const dependency of Object.keys(pkg.dependencies ?? {})) {
    copy(dependency, directory, target);
  }
}

copy('axios', process.cwd(), process.argv[2]);
NODE

"$work/runtime/node" -e 'require(process.argv[1])' "$work/app/dist/smartSearchInference.js"
COPYFILE_DISABLE=1 tar -czf "$output" -C "$work" BUILD_COMMIT runtime app
shasum -a 256 "$output"
